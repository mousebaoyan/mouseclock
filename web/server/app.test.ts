import { expect, test } from "vitest";
import { broken } from "../test/mousepocket/broken.ts";
import contract from "../test/mousepocket/contract.json" with { type: "json" };
import { fakeUsers } from "../test/fake-mousehole.ts";
import { app, describeApi } from "./app.ts";
import { login } from "./modules/accounts/service.ts";
import { db } from "./platform/db.ts";

test("unknown API paths answer in the error format of api.md §1", async () => {
  const res = await app.request("/api/v1/nothing-here");
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: { code: "not_found", message: "接口不存在" } });
});

test("the health check reaches the database", async () => {
  const res = await app.request("/healthz");
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("ok");
});

test("a crawler that doesn't heed robots.txt gets nothing", async () => {
  const agent =
    "Mozilla/5.0 (compatible; meta-externalagent/1.1 (+https://developers.facebook.com))";
  expect((await app.request("/colleges", { headers: { "user-agent": agent } })).status).toBe(403);
});

// Says it is 2 MB, which is enough to be turned down for.
function sendLarge(path: string) {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": String(2 * 1024 * 1024) },
    body: JSON.stringify("x"),
  });
}

test("a guest can't have the site read a huge body, though the crawler sends large ones", async () => {
  expect((await sendLarge("/api/v1/programs/1/feedback")).status).toBe(413);
  expect((await sendLarge("/api/v1/crawler/extractions")).status).toBe(401);
});

test("the proxy's log is told who asked, also when they are turned down", async () => {
  const session = await login(fakeUsers[0], "fake", { ip: null, userAgent: "test" });
  const as = { headers: { cookie: `mouseclock_session=${session}` } };
  const { user_id, id } = await db
    .selectFrom("sessions")
    .select(["user_id", "id"])
    .executeTakeFirstOrThrow();
  for (const path of ["/api/v1/me", "/api/v1/admin/limit-hits"]) {
    const res = await app.request(path, as);
    expect(res.headers.get("x-viewer")).toBe(`user ${user_id} session ${id}`);
  }
  expect((await app.request("/api/v1/me")).headers.get("x-viewer")).toBeNull();
});

// Phones that don't update go on asking for the same (docs/design.md §11.6).
test("everything the phone app asks for is still there", () => {
  expect(broken(contract, describeApi())).toEqual([]);
});
