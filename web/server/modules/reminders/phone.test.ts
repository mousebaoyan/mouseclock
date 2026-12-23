import { testClient } from "hono/testing";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { fakeUsers, told } from "../../../test/fake-mousehole.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import { env } from "../../platform/env.ts";
import { login } from "../accounts/service.ts";
import { sendMessages, tellPhones } from "./messages.ts";

const v1 = testClient(app).api.v1;
const [mouse, hamster] = fakeUsers;
const mine = { headers: { cookie: "", origin: env.PUBLIC_URL } };

beforeAll(async () => {
  const client = { ip: null, userAgent: "Mousepocket/1.0 (Android 16; Xiaomi 17)" };
  mine.headers.cookie = `mouseclock_session=${await login(mouse, "fake", client)}`;
  await login(hamster, "fake", client);
});

beforeEach(async () => {
  await db.deleteFrom("emails").execute();
  await db.deleteFrom("messages").execute();
});

async function send(...people: typeof fakeUsers) {
  const users = await db
    .selectFrom("users")
    .select("id")
    .where(
      "mousehole_id",
      "in",
      people.map((p) => p.id),
    )
    .execute();
  const message = { title: "快截止了", body: "还剩 3 天", link: "/programs/1" } as const;
  await db.transaction().execute((trx) =>
    sendMessages(
      trx,
      "deadline_soon",
      users.map(({ id }) => ({ user_id: id, ...message })),
    ),
  );
}

// Each email: how many minutes it waits before it goes, or that it won't.
async function emails() {
  const rows = await db
    .selectFrom("emails")
    .select(["created_at", "next_at", "dropped_at"])
    .orderBy("id")
    .execute();
  return rows.map((e) =>
    e.dropped_at ? "dropped" : (e.next_at.getTime() - e.created_at.getTime()) / 60_000,
  );
}

async function messages() {
  const res = await v1.messages.$get({ query: {} }, mine);
  if (res.status !== 200) throw new Error(`status ${res.status}`);
  return (await res.json()).items;
}

test("mousehole is told once whose the new messages are, for their phones", async () => {
  told.length = 0;
  await send(mouse, hamster);
  await send(mouse);
  await tellPhones();
  await tellPhones();
  expect(told.map((ids) => new Set(ids))).toEqual([new Set([mouse.id, hamster.id])]);
});

test("an email waits for a phone that shows messages, and doesn't go once it has shown them", async () => {
  await v1.me.phone.$put({ json: { notifies: true } }, mine);
  await send(mouse, hamster);
  expect(new Set(await emails())).toEqual(new Set([10, 0]));
  const [first] = await messages();
  await send(mouse);
  expect((await v1.messages.shown.$post({ json: { ids: [first.id] } }, mine)).status).toBe(204);
  expect((await emails()).slice(-1)).toEqual([10]);
  expect((await emails()).filter((e) => e === "dropped")).toHaveLength(1);
  // Shown isn't seen.
  expect((await messages()).map((m) => m.seen)).toEqual([false, false]);
});

test("an email doesn't wait for a phone not heard from for days, nor for one that shows nothing", async () => {
  await v1.me.phone.$put({ json: { notifies: true } }, mine);
  await db
    .updateTable("sessions")
    .set({ last_seen_at: new Date(Date.now() - 4 * 24 * 3600_000) })
    .execute();
  await send(mouse);
  await v1.me.phone.$put({ json: { notifies: false } }, mine);
  await send(mouse);
  expect(await emails()).toEqual([0, 0]);
});
