import { testClient } from "hono/testing";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { fakeUsers, type FakeUser } from "../../../test/fake-mousehole.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import { env } from "../../platform/env.ts";
import { clearOldHits, recordHits } from "./limits.ts";
import { login } from "./service.ts";

const api = testClient(app).api.v1;
type As = { headers: Record<string, string> };
let member: As, admin: As, owner: As;

async function session(profile: FakeUser): Promise<As> {
  const token = await login(profile, "fake", { ip: null, userAgent: "test" });
  return { headers: { cookie: `mouseclock_session=${token}`, origin: env.PUBLIC_URL } };
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  [member, admin, owner] = await Promise.all(
    [fakeUsers[0], fakeUsers[2], fakeUsers[3]].map(session),
  );
});
afterAll(() => vi.useRealTimers());
beforeEach(async () => {
  // 11:00 in Beijing, on a whole minute.
  vi.setSystemTime(new Date("2026-12-27T03:00:00Z"));
  await db.deleteFrom("limit_hits").execute();
});

// A request from `ip`, as the proxy in front tells it.
function from(ip: string, headers: Record<string, string> = {}) {
  return { headers: { ...headers, "x-real-ip": ip } };
}

const nothing = "/api/v1/nothing";
const nextMinute = () => vi.setSystemTime(Date.now() + 60_000);

async function statuses(times: number, ask: () => Response | Promise<Response>) {
  const seen = new Map<number, number>();
  for (let i = 0; i < times; i++) {
    const { status } = await ask();
    seen.set(status, (seen.get(status) ?? 0) + 1);
  }
  return Object.fromEntries(seen);
}

async function hits(as: As, who?: "member" | "guest") {
  const res = await api.admin["limit-hits"].$get({ query: { who } }, as);
  if (res.status !== 200) throw new Error(`status ${res.status}`);
  return (await res.json()).items;
}

test("240 requests a minute a member, wherever they are", async () => {
  const phone = await session(fakeUsers[0]);
  expect(await statuses(120, () => app.request(nothing, member))).toEqual({ 404: 120 });
  expect(await statuses(121, () => app.request(nothing, phone))).toEqual({ 404: 120, 429: 1 });
  expect((await app.request("/api/v1/schools/999999/logo", member)).status).toBe(404);
  expect((await app.request(nothing, admin)).status).toBe(404);
  nextMinute();
  expect((await app.request(nothing, member)).status).toBe(404);
});

test("1200 requests a minute for all guests together, while members go on", async () => {
  // One address held back by its own limit takes none of the others'.
  expect(await statuses(200, () => app.request(nothing, from("203.0.113.0")))).toEqual({
    404: 120,
    429: 80,
  });
  for (let i = 1; i < 10; i++) {
    await statuses(120, () => app.request(nothing, from(`203.0.113.${i}`)));
  }
  const over = await app.request(nothing, from("203.0.113.10"));
  expect(over.status).toBe(429);
  expect(await over.json()).toMatchObject({ error: { code: "rate_limited" } });
  expect((await app.request(nothing, member)).status).toBe(404);

  // Opened in a browser, it leads to logging in, back to the page asked for.
  const page = await app.request(
    '/colleges?q="><script>',
    from("203.0.113.10", { accept: "text/html" }),
  );
  expect(page.status).toBe(429);
  const next = encodeURIComponent("/colleges?q=%22%3E%3Cscript%3E");
  expect(await page.text()).toContain(`<a href="/login?next=${next}">`);
  expect((await app.request("/login", from("203.0.113.10"))).status).toBe(302);
});

test("who went past a limit is kept, a day at a time", async () => {
  const guest = from("203.0.113.7", { "user-agent": "scraper/1.0" });
  await statuses(123, () => app.request(nothing, guest));
  await recordHits();
  nextMinute();
  await statuses(121, () => app.request(nothing, guest));
  // What PostgreSQL can't hold in text doesn't cost the minute's records.
  await app.request("/api/v1/%00", guest);
  // One row for a member, though each request comes from another address.
  let address = 0;
  await statuses(33, () =>
    api.me.tokens[":id"].$delete(
      { param: { id: "999999" } },
      from(`198.51.100.${address++}`, member.headers),
    ),
  );
  await recordHits();

  const minute = Date.now() / 1000;
  const [first, second] = await hits(owner);
  expect([first, second].toSorted((a, b) => a.id - b.id)).toMatchObject([
    {
      rule: "guest",
      user: null,
      ip: "203.0.113.7",
      user_agent: "scraper/1.0",
      path: "GET /api/v1/%00",
      times: 5,
      first_at: minute - 60,
      last_at: minute,
    },
    {
      rule: "write",
      user: {
        display_name: "鼠鼠",
        avatar_url: null,
        url: `${env.MOUSEHOLE_URL}/u/1`,
      },
      ip: "198.51.100.32",
      user_agent: "",
      path: "DELETE /api/v1/me/tokens/999999",
      times: 3,
      first_at: minute,
      last_at: minute,
    },
  ]);
  // Admins see who, but not quite where, as on mousehole; members none of it.
  expect((await hits(admin, "guest")).map((hit) => hit.ip)).toEqual(["203.0.113.*"]);
  expect((await hits(admin, "member")).map((hit) => hit.rule)).toEqual(["write"]);
  expect((await api.admin["limit-hits"].$get({ query: {} }, member)).status).toBe(403);

  // The next day is another record; after 180 days they go.
  vi.setSystemTime(new Date("2026-12-27T16:00:00Z"));
  await statuses(121, () => app.request(nothing, guest));
  await recordHits();
  expect((await hits(owner, "guest")).map((hit) => hit.times)).toEqual([1, 5]);
  vi.setSystemTime(new Date("2027-06-25T10:00:00Z"));
  await clearOldHits();
  // The session from half a year ago has ended.
  expect((await hits(await session(fakeUsers[3]))).map((hit) => hit.times)).toEqual([1]);
});

test("a day of far more requests than people make is kept, though none is turned down", async () => {
  for (let i = 0; i < 10; i++) {
    expect(await statuses(100, () => app.request(nothing, from("203.0.113.8")))).toEqual({
      404: 100,
    });
    nextMinute();
  }
  await recordHits();
  expect(await hits(owner)).toEqual([]);
  await statuses(3, () => app.request(nothing, from("203.0.113.8")));
  await recordHits();
  await app.request(nothing, from("203.0.113.8"));
  await recordHits();
  expect(await hits(owner)).toMatchObject([{ rule: "busy", ip: "203.0.113.8", times: 1004 }]);
});
