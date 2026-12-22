import { testClient } from "hono/testing";
import { beforeAll, expect, test } from "vitest";
import { fakeUsers } from "../../../test/fake-mousehole.ts";
import { app } from "../../app.ts";
import type { Actor } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { env } from "../../platform/env.ts";
import { login, resolveSession } from "../accounts/service.ts";
import { LOGO_MAX_BYTES } from "./logo-files.ts";
import { createSchool } from "./service.ts";

const api = testClient(app).api.v1;
let admin = { headers: { cookie: "", origin: env.PUBLIC_URL } };
let adminId = 0;

beforeAll(async () => {
  const token = await login(fakeUsers[2], "fake-3", { ip: null, userAgent: "test" });
  admin = { headers: { cookie: `mouseclock_session=${token}`, origin: env.PUBLIC_URL } };
  const session = await resolveSession(token);
  if (!session) throw new Error("Login did not create a session");
  adminId = session.viewer.id;
});

test("admins put up and take down a school's emblem, which anyone loads from its address", async () => {
  const actor: Actor = { user_id: adminId, via: "web" };
  const school = await createSchool(actor, { name: "校徽大学", short_names: [], tier: null });
  expect(school.logo).toBeNull();
  const put = (type: string, body: Uint8Array<ArrayBuffer>) =>
    app.request(`/api/v1/admin/schools/${school.id}/logo`, {
      method: "PUT",
      headers: { ...admin.headers, "content-type": type },
      body,
    });
  expect((await put("text/html", new Uint8Array([1]))).status).toBe(400);
  expect((await put("image/png", new Uint8Array(LOGO_MAX_BYTES + 1))).status).toBe(413);
  expect((await put("image/png", new Uint8Array([1, 2, 3]))).status).toBe(204);
  const res = await api.admin.schools[":id"].$get({ param: { id: String(school.id) } }, admin);
  if (res.status !== 200) throw new Error("School failed");
  const { logo } = await res.json();
  if (logo === null) throw new Error("No emblem");
  expect(logo).toMatch(new RegExp(`^/api/v1/schools/${school.id}/logo\\?v=\\d+$`));
  // No sign-in needed; it changes address when it changes, so browsers may keep it, and an SVG
  // opened on its own runs nothing.
  const image = await app.request(logo);
  expect(image.headers.get("content-type")).toBe("image/png");
  expect(image.headers.get("cache-control")).toContain("immutable");
  expect(image.headers.get("content-security-policy")).toContain("sandbox");
  expect(new Uint8Array(await image.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  const removed = await app.request(`/api/v1/admin/schools/${school.id}/logo`, {
    method: "DELETE",
    headers: admin.headers,
  });
  expect(removed.status).toBe(204);
  expect((await app.request(logo)).status).toBe(404);
  const logs = await db
    .selectFrom("audit_log")
    .select("detail")
    .where("target_type", "=", "school")
    .where("target_id", "=", school.id)
    .orderBy("id")
    .execute();
  expect(logs.map((log) => log.detail)).toEqual([
    expect.objectContaining({ before: null }),
    { via: "web", logo: "image/png" },
    { via: "web", logo: null },
  ]);
});

test("school lists are searchable by name or any short name, and paginated; owners may manage too", async () => {
  const owner = await login(fakeUsers[3], "fake-4", { ip: null, userAgent: "test" });
  const options = { headers: { cookie: `mouseclock_session=${owner}`, origin: env.PUBLIC_URL } };
  for (let i = 0; i < 21; i++) {
    expect(
      (
        await api.admin.schools.$post(
          { json: { name: `分页大学${i}`, short_names: ["分页", `FY${i}`], tier: null } },
          options,
        )
      ).status,
    ).toBe(201);
  }
  const first = await api.admin.schools.$get({ query: { q: "分页", page: "1" } }, options);
  if (first.status !== 200) throw new Error("List failed");
  const page = await first.json();
  expect(page.items).toHaveLength(20);
  expect(page).toMatchObject({ total: 21, page: 1, per_page: 20 });
  const second = await api.admin.schools.$get({ query: { q: "分页", page: "2" } }, options);
  expect(await second.json()).toMatchObject({ items: [{ name: "分页大学20" }], total: 21 });
  const named = await api.admin.schools.$get({ query: { q: "fy20" } }, options);
  expect(await named.json()).toMatchObject({ items: [{ name: "分页大学20" }], total: 1 });
  const wider = await api.admin.schools.$get({ query: { q: "分页", per_page: "50" } }, options);
  if (wider.status !== 200) throw new Error("List failed");
  expect((await wider.json()).items).toHaveLength(21);
  const odd = await api.admin.schools.$get({ query: { per_page: "30" } }, options);
  expect(odd.status).toBe(400);
});
