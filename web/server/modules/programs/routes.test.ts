import { randomBytes } from "node:crypto";
import { testClient } from "hono/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { fakeUsers, type FakeUser } from "../../../test/fake-mousehole.ts";
import { addNotice } from "../../../test/programs.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import { env } from "../../platform/env.ts";
import { login } from "../accounts/service.ts";
import type { ApplyValue, ExtractedFields, Kind, Role, Stage } from "./schemas.ts";
import { deleteProgram, rebuild } from "./record.ts";

const api = testClient(app).api.v1;
const now = new Date("2026-05-15T04:00:00Z");
let member = { headers: { cookie: "" } };
let frozen = { headers: { cookie: "" } };

async function session(profile: FakeUser) {
  const token = await login(profile, "fake", { ip: null, userAgent: "test" });
  return { headers: { cookie: `mouseclock_session=${token}` } };
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  [member, frozen] = await Promise.all([session(fakeUsers[0]), session(fakeUsers[5])]);
});

afterAll(() => vi.useRealTimers());
beforeEach(async () => {
  vi.setSystemTime(now);
  await sql`truncate schools cascade`.execute(db);
});

async function college() {
  const school = await db
    .insertInto("schools")
    .values({ name: "测试大学", short_names: ["测试大"], tier: "985" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const { id } = await db
    .insertInto("colleges")
    .values({
      school_id: school.id,
      name: "计算机学院",
      kind: "college",
      region: "北京",
      directions: ["计算机"],
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const source = await db
    .insertInto("sources")
    .values({ college_id: id, url: "https://college.example/notices" })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { collegeId: id, sourceId: source.id };
}

const said = (quote: string, attachment?: number) => ({
  evidence: [attachment === undefined ? { quote } : { quote, attachment }],
  confidence: 0.9,
});

function address(id: number | string, i: number) {
  return `https://college.example/notices/${id}-${i}`;
}

// A program with a version per notice, in order; the first version gives the apply field.
async function program(
  { collegeId, sourceId }: Awaited<ReturnType<typeof college>>,
  {
    apply,
    notices = [{ role: "call" }],
    ...rest
  }: {
    cohort?: number;
    kind?: Kind;
    apply?: ApplyValue;
    notices?: { role: Role; published_on?: string; fields?: ExtractedFields }[];
  },
) {
  let id = 0;
  for (const [i, { role, published_on = "2026-05-01", fields }] of notices.entries()) {
    const given = i === 0 && apply && { apply: { value: apply, ...said("报名时间") } };
    id = await addNotice(sourceId, {
      title: `通知 ${i + 1}`,
      url: address(i === 0 ? "new" : id, i),
      published_on,
      program_id: i === 0 ? undefined : id,
      college_id: collegeId,
      role,
      ...rest,
      fields: { ...given, ...fields },
    });
  }
  await db
    .updateTable("notices")
    .set({ url: address(id, 0) })
    .where("url", "=", address("new", 0))
    .execute();
  return id;
}

const until = (date: string) => ({ end: { date } });

test("members get the whole cohort with the table's fields, by deadline", async () => {
  const seeded = await college();
  const open = await program(seeded, {
    apply: { start: { date: "2026-05-10" }, end: { date: "2026-06-01", time: "17:00" } },
  });
  const closed = await program(seeded, { apply: until("2026-05-01") });
  const rolling = await program(seeded, { apply: { rolling: true } });
  await program(seeded, { cohort: 2028, apply: until("2026-06-01") });
  const removed = await program(seeded, { apply: until("2026-06-01") });
  await db.updateTable("programs").set({ deleted_at: now }).where("id", "=", removed).execute();

  const res = await api.programs.$get({ query: { cohort: "2027" } }, member);
  expect(res.status).toBe(200);
  if (res.status !== 200) throw new Error("Table failed");
  const { programs } = await res.json();
  expect(programs.map((item) => item.id)).toEqual([closed, open, rolling]);
  expect(programs[1]).toEqual({
    id: open,
    school: { name: "测试大学", short_names: ["测试大"], tier: "985", logo: null },
    college: {
      id: seeded.collegeId,
      name: "计算机学院",
      region: "北京",
      directions: ["计算机"],
      tags: [],
    },
    kind: "summer_camp",
    name: "夏令营",
    apply: { start: { date: "2026-05-10" }, end: { date: "2026-06-01", time: "17:00" } },
    apply_start: Date.parse("2026-05-09T16:00:00Z") / 1000,
    apply_deadline: Date.parse("2026-06-01T09:00:00Z") / 1000,
    closes_at: Date.parse("2026-06-01T09:00:00Z") / 1000,
    subscribers: 0,
    disputed: false,
    notice: { url: `https://college.example/notices/${open}-0`, published_on: "2026-05-01" },
  });
  // No deadline: over when the cohort's recommendation is, at the end of October.
  expect(programs[2]).toMatchObject({
    apply: { rolling: true },
    apply_deadline: null,
    closes_at: Date.parse("2026-10-31T16:00:00Z") / 1000,
  });
});

// The 2027 table as `options` sees it.
async function table(options: object) {
  const res = await api.programs.$get({ query: { cohort: "2027" } }, options);
  if (res.status !== 200) throw new Error("Table failed");
  return (await res.json()).programs.map((item) => item.id);
}

test("guests and frozen accounts see the whole table, as members do", async () => {
  const seeded = await college();
  await program(seeded, { apply: until("2026-05-14") });
  await program(seeded, { apply: { rolling: true } });
  for (const day of [21, 16, 19, 17, 20, 18]) {
    await program(seeded, { apply: until(`2026-05-${day}`) });
  }
  const all = await table(member);
  expect(all).toHaveLength(8);
  for (const options of [{}, frozen]) expect(await table(options)).toEqual(all);
});

// The 2027 programs these filters pick, which aren't kept by ETag.
async function picked(query: Record<string, string>) {
  const res = await api.programs.$get({ query: { cohort: "2027", ...query } }, member);
  if (res.status !== 200) throw new Error("Table failed");
  expect(res.headers.get("etag")).toBeNull();
  return (await res.json()).programs.map((p) => p.id);
}

test("the table narrows by keyword, kind and whether it's closed", async () => {
  const seeded = await college();
  const closed = await program(seeded, { apply: until("2026-05-01") });
  const soon = [];
  for (const day of [16, 17, 18, 19, 20]) {
    soon.push(await program(seeded, { apply: until(`2026-05-${day}`) }));
  }
  await db
    .updateTable("programs")
    .set({ kind: "pre_recommendation", name: "预推免" })
    .where("id", "=", soon[0])
    .execute();
  const school = await db
    .insertInto("schools")
    .values({ name: "另一大学", short_names: ["PKU"] })
    .returning("id")
    .executeTakeFirstOrThrow();
  const other = await db
    .insertInto("colleges")
    .values({ school_id: school.id, name: "软件学院", kind: "college", region: "上海" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const source = await db
    .insertInto("sources")
    .values({ college_id: other.id, url: "https://other.example/notices" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const later = await program(
    { collegeId: other.id, sourceId: source.id },
    { apply: until("2026-06-01") },
  );
  // No deadline, but the event is over.
  const event = { value: { end: { date: "2026-05-10" } }, evidence: [], confidence: 1 };
  const ended = await program(seeded, { notices: [{ role: "call", fields: { event } }] });

  expect(await picked({ q: "pku" })).toEqual([later]);
  expect(await picked({ q: " " })).toEqual([closed, ...soon, later, ended]);
  expect(await picked({ q: "计算机" })).toEqual([closed, ...soon, ended]);
  expect(await picked({ q: "预推" })).toEqual([soon[0]]);
  expect(await picked({ kind: "pre_recommendation" })).toEqual([soon[0]]);
  expect(await picked({ closed: "true" })).toEqual([closed, ended]);
  expect(await picked({ closed: "false", kind: "summer_camp" })).toEqual([...soon.slice(1), later]);
});

test("the link goes to the latest call, or else the latest version", async () => {
  const seeded = await college();
  const called = await program(seeded, {
    notices: [
      { role: "call", published_on: "2026-04-01" },
      { role: "call", published_on: "2026-04-10" },
      { role: "update", published_on: "2026-04-20" },
    ],
  });
  const uncalled = await program(seeded, {
    notices: [
      { role: "update", published_on: "2026-04-01" },
      { role: "result", published_on: "2026-05-01" },
    ],
  });
  const res = await api.programs.$get({ query: { cohort: "2027" } }, member);
  if (res.status !== 200) throw new Error("Table failed");
  const notices = new Map((await res.json()).programs.map((item) => [item.id, item.notice]));
  expect(notices).toEqual(
    new Map([
      [called, { url: `https://college.example/notices/${called}-1`, published_on: "2026-04-10" }],
      [
        uncalled,
        { url: `https://college.example/notices/${uncalled}-1`, published_on: "2026-05-01" },
      ],
    ]),
  );
});

test("a cohort is required", async () => {
  for (const query of ["", "?cohort=next", "?cohort=1999"]) {
    const res = await app.request(`/api/v1/programs${query}`, member);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_request" } });
  }
});

test("a browser keeps the table until a version or an admin changes something", async () => {
  const seeded = await college();
  await program(seeded, { apply: until("2026-06-01") });
  const url = "/api/v1/programs?cohort=2027";
  const ask = (etag: string) =>
    app.request(url, { headers: { ...member.headers, "if-none-match": etag } });
  const first = await app.request(url, member);
  const etag = first.headers.get("etag") ?? "";
  expect(etag).toMatch(/^".+"$/);
  expect(first.headers.get("cache-control")).toBe("private, no-cache");
  const unchanged = await ask(etag);
  expect(unchanged.status).toBe(304);
  expect(await unchanged.text()).toBe("");
  // Only as pages ask: a cohort given twice is turned down, not taken for the one kept.
  const twice = await app.request(`${url}&cohort=2027`, {
    headers: { ...member.headers, "if-none-match": etag },
  });
  expect(twice.status).toBe(400);
  expect(twice.headers.get("etag")).toBeNull();

  await program(seeded, { apply: until("2026-06-02") });
  const versioned = await ask(etag);
  expect(versioned.status).toBe(200);
  const next = versioned.headers.get("etag") ?? "";
  expect(next).not.toBe(etag);

  const { id } = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
  await db
    .insertInto("audit_log")
    .values({ user_id: id, action: "update_school", target_type: "school", target_id: 1 })
    .execute();
  expect((await ask(next)).status).toBe(200);

  const other = await app.request("/api/v1/programs?cohort=2028", {
    headers: { ...member.headers, "if-none-match": next },
  });
  expect(other.status).toBe(200);

  // A guest's browser keeps it the same way.
  const current = (await app.request(url)).headers.get("etag") ?? "";
  expect((await app.request(url, { headers: { "if-none-match": current } })).status).toBe(304);
});

test("a cohort downloads as the table's columns for a spreadsheet, or as JSON with every field", async () => {
  const seeded = await college();
  const quote = [{ quote: "报名时间" }];
  const id = await program(seeded, {
    apply: { start: { date: "2026-05-10" }, end: { date: "2026-06-01", time: "17:00" } },
    notices: [
      {
        role: "call",
        fields: {
          apply_url: { value: "https://yz.example/apply", evidence: quote, confidence: 1 },
        },
      },
    ],
  });
  // What a notice wrote that a spreadsheet would run stays text.
  await db.updateTable("programs").set({ name: '=1+1,"夏令营"' }).where("id", "=", id).execute();
  const download = (format: "csv" | "json", headers: Record<string, string> = member.headers) =>
    api.export.$get({ query: { cohort: "2027", format } }, { headers });

  const csv = await download("csv");
  expect(csv.status).toBe(200);
  expect(csv.headers.get("content-disposition")).toBe('attachment; filename="mouseclock-2027.csv"');
  // Starting with a byte order mark, which decoding takes off.
  const bytes = new Uint8Array(await csv.arrayBuffer());
  expect(bytes.slice(0, 3)).toEqual(new Uint8Array([0xef, 0xbb, 0xbf]));
  expect(new TextDecoder().decode(bytes)).toBe(
    "学校,学院,类型,名称,报名时间,报名入口,原文链接\r\n" +
      `测试大学,计算机学院,夏令营,"'=1+1,""夏令营""",5月10日 至 6月1日 17:00,https://yz.example/apply,https://college.example/notices/${id}-0\r\n`,
  );

  const json = await download("json");
  expect(await json.json()).toMatchObject({
    cohort: 2027,
    programs: [
      {
        id,
        notice: { url: `https://college.example/notices/${id}-0` },
        fields: [
          { field: "apply:start", label: "报名开始" },
          { field: "apply:end", label: "报名截止" },
          { field: "apply_url", value: "https://yz.example/apply", evidence: quote },
        ],
      },
    ],
  });
  // Unchanged, it isn't sent again; guests get none.
  const etag = json.headers.get("etag");
  if (etag === null) throw new Error("No ETag");
  const again = { ...member.headers, "if-none-match": etag };
  expect((await download("json", again)).status).toBe(304);
  expect((await download("csv", {})).status).toBe(401);
  // Ten made a minute.
  for (let i = 0; i < 8; i++) expect((await download("csv")).status).toBe(200);
  expect((await download("csv")).status).toBe(429);
  expect((await download("json", again)).status).toBe(304);
});

test("the table carries the college tags that count, and a vote changes its tag", async () => {
  const seeded = await college();
  await program(seeded, { apply: until("2026-06-01") });
  const { id: tag } = await db
    .selectFrom("college_tags")
    .select("id")
    .where("name", "=", "看重科研")
    .executeTakeFirstOrThrow();
  const query = { cohort: "2027" };
  const etag = (await api.programs.$get({ query }, member)).headers.get("etag") ?? "";
  expect(etag).toMatch(/^".+"$/);
  for (const profile of fakeUsers.slice(0, 3)) {
    const param = { id: String(seeded.collegeId), tag: String(tag) };
    await api.colleges[":id"].tags[":tag"].$put({ param }, await writer(profile));
  }
  const res = await api.programs.$get(
    { query },
    { headers: { ...member.headers, "if-none-match": etag } },
  );
  if (res.status !== 200) throw new Error("Table failed");
  expect((await res.json()).programs.map((p) => p.college.tags)).toEqual([["看重科研"]]);
});

test("a change committed after a later one still changes the tag", async () => {
  const seeded = await college();
  await program(seeded, { apply: until("2026-06-01") });
  const url = "/api/v1/programs?cohort=2027";
  const { id: userId } = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
  const entry = { user_id: userId, action: "update_school", target_type: "school", target_id: 1 };
  // The first transaction takes the lower id, then waits while a second one commits.
  const held = Promise.withResolvers<void>();
  const taken = Promise.withResolvers<void>();
  const slow = db.transaction().execute(async (trx) => {
    await trx.insertInto("audit_log").values(entry).execute();
    taken.resolve();
    await held.promise;
  });
  await taken.promise;
  await db.insertInto("audit_log").values(entry).execute();
  const etag = (await app.request(url, member)).headers.get("etag") ?? "";
  held.resolve();
  await slow;
  const after = await app.request(url, { headers: { ...member.headers, "if-none-match": etag } });
  expect(after.status).toBe(200);
});

test("a program's page has its fields in order, every part with its evidence", async () => {
  const seeded = await college();
  const id = await program(seeded, {
    notices: [
      {
        role: "call",
        fields: {
          apply: {
            value: { start: { date: "2026-05-10" }, end: { date: "2026-06-01" } },
            ...said("5 月 10 日至 6 月 1 日报名"),
          },
          event: { value: { start: { month: "2026-07" }, mode: "offline" }, ...said("7 月线下") },
          dates: {
            value: [
              { label: "公布名单", end: { month: "2026-06", part: "late" } },
              { label: "材料截止", end: { date: "2026-06-03" } },
            ],
            ...said("材料 6 月 3 日前寄到，名单 6 月下旬公布"),
          },
          majors: { value: ["计算机科学与技术"], ...said("招收计算机科学与技术", 0) },
        },
      },
      {
        role: "update",
        fields: { apply: { value: { end: { date: "2026-06-05" } }, ...said("延长至 6 月 5 日") } },
      },
    ],
  });
  const { id: user } = await db
    .selectFrom("users")
    .select("id")
    .where("display_name", "=", "鼠鼠")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("edits")
    .values({
      program_id: id,
      field: "quota",
      new_value: JSON.stringify("20 人"),
      reason: "原文写了名额",
      basis: "https://college.example/notices/1",
      user_id: user,
      via: "web",
    })
    .execute();
  await db.transaction().execute((trx) => rebuild(trx, id));
  await db
    .updateTable("programs")
    .set({ verified_by: user, verified_at: now })
    .where("id", "=", id)
    .execute();

  const res = await api.programs[":id"].$get({ param: { id: String(id) } }, member);
  if (res.status !== 200) throw new Error("Detail failed");
  const snapshots = await db
    .selectFrom("program_versions")
    .select("snapshot_id")
    .where("program_id", "=", id)
    .orderBy("number")
    .execute();
  const [first, second] = snapshots.map(({ snapshot_id }, i) => ({
    number: i + 1,
    snapshot_id,
    notice: { title: `通知 ${i + 1}`, url: `https://college.example/notices/${id}-${i}` },
  }));
  expect(await res.json()).toEqual({
    id,
    school: { name: "测试大学", tier: "985", logo: null },
    college: { id: seeded.collegeId, name: "计算机学院", region: "北京" },
    cohort: 2027,
    kind: "summer_camp",
    name: "夏令营",
    apply_start: Date.parse("2026-05-09T16:00:00Z") / 1000,
    apply_deadline: Date.parse("2026-06-05T16:00:00Z") / 1000,
    closes_at: Date.parse("2026-06-05T16:00:00Z") / 1000,
    subscribers: 0,
    disputed: false,
    verified: { by: "鼠鼠", at: now.getTime() / 1000 },
    notice: { ...first.notice, published_on: "2026-05-01", removed: false },
    fields: [
      {
        field: "apply:start",
        label: "报名开始",
        value: { date: "2026-05-10" },
        ...said("5 月 10 日至 6 月 1 日报名"),
        version: first,
      },
      {
        field: "apply:end",
        label: "报名截止",
        value: { date: "2026-06-05" },
        ...said("延长至 6 月 5 日"),
        version: second,
      },
      {
        field: "event:start",
        label: "活动开始",
        value: { month: "2026-07" },
        ...said("7 月线下"),
        version: first,
      },
      {
        field: "event:mode",
        label: "活动形式",
        value: "offline",
        ...said("7 月线下"),
        version: first,
      },
      {
        field: "dates:材料截止",
        label: "材料截止",
        value: { end: { date: "2026-06-03" } },
        ...said("材料 6 月 3 日前寄到，名单 6 月下旬公布"),
        version: first,
      },
      {
        field: "dates:公布名单",
        label: "公布名单",
        value: { end: { month: "2026-06", part: "late" } },
        ...said("材料 6 月 3 日前寄到，名单 6 月下旬公布"),
        version: first,
      },
      {
        field: "majors",
        label: "招收专业",
        value: ["计算机科学与技术"],
        ...said("招收计算机科学与技术", 0),
        version: first,
      },
      {
        field: "quota",
        label: "招收名额",
        value: "20 人",
        evidence: [],
        confidence: null,
        version: null,
      },
    ],
  });
});

test("versions list their notices, what each changed and the attachments", async () => {
  const seeded = await college();
  const id = await program(seeded, {
    apply: until("2026-06-01"),
    notices: [
      { role: "call" },
      { role: "update", fields: { apply: { value: until("2026-06-05"), ...said("延长") } } },
    ],
  });
  const versions = await db
    .selectFrom("program_versions")
    .select(["number", "snapshot_id"])
    .where("program_id", "=", id)
    .orderBy("number")
    .execute();
  const snapshot = versions[1].snapshot_id;
  await db
    .insertInto("attachments")
    .values(
      [0, 1, 2].map((position) => ({
        snapshot_id: snapshot,
        position,
        name: `附件${position}.pdf`,
        url: `https://college.example/files/${position}.pdf`,
        content_type: "application/pdf",
        text: "",
        read_from_pictures: false,
        ...[
          { data: Buffer.from("%PDF") },
          { failure: "download_failed", detail: "HTTP 403" },
          // What a site names without an extension.
          {
            name: "640",
            content_type: "application/octet-stream",
            data: Buffer.from("89504e470d0a1a0a", "hex"),
          },
        ][position],
      })),
    )
    .execute();

  const res = await api.programs[":id"].versions.$get({ param: { id: String(id) } }, member);
  if (res.status !== 200) throw new Error("Versions failed");
  const { versions: listed } = await res.json();
  expect(listed).toEqual([
    {
      number: 2,
      role: "update",
      changes: ["apply:end"],
      replaced: [
        { field: "apply:end", before: { date: "2026-06-01" }, after: { date: "2026-06-05" } },
      ],
      notice: {
        title: "通知 2",
        url: `https://college.example/notices/${id}-1`,
        published_on: "2026-05-01",
        removed: false,
      },
      snapshot: { id: snapshot, fetched_at: now.getTime() / 1000 },
      attachments: [
        {
          position: 0,
          name: "附件0.pdf",
          content_type: "application/pdf",
          size: 4,
          picture: false,
          failure: null,
          detail: "",
        },
        {
          position: 1,
          name: "附件1.pdf",
          content_type: "application/pdf",
          size: null,
          picture: false,
          failure: "download_failed",
          detail: "HTTP 403",
        },
        {
          position: 2,
          name: "640",
          content_type: "application/octet-stream",
          size: 8,
          picture: true,
          failure: null,
          detail: "",
        },
      ],
    },
    expect.objectContaining({ number: 1, role: "call", attachments: [] }),
  ]);

  const file = await api.snapshots[":id"].attachments[":position"].$get(
    { param: { id: String(snapshot), position: "0" } },
    member,
  );
  expect(file.status).toBe(200);
  expect(file.headers.get("content-disposition")).toBe(
    `attachment; filename*=UTF-8''${encodeURIComponent("附件0.pdf")}`,
  );
  expect(file.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await file.text()).toBe("%PDF");
  const missing = await api.snapshots[":id"].attachments[":position"].$get(
    { param: { id: String(snapshot), position: "1" } },
    member,
  );
  expect(missing.status).toBe(404);
});

test("a large file comes whole, and a day's files end at a hundred, a large one as several", async () => {
  const id = await program(await college(), { notices: [{ role: "call" }] });
  const { snapshot_id } = await db
    .selectFrom("program_versions")
    .select("snapshot_id")
    .where("program_id", "=", id)
    .executeTakeFirstOrThrow();
  const large = randomBytes(3 * 1024 * 1024 + 1);
  await db
    .insertInto("attachments")
    .values(
      [large, Buffer.from("%PDF")].map((data, position) => ({
        snapshot_id,
        position,
        name: `附件${position}.pdf`,
        url: `https://college.example/files/${position}.pdf`,
        content_type: "application/pdf",
        text: "",
        read_from_pictures: false,
        data,
      })),
    )
    .execute();
  const download = (position: number, as = member) =>
    api.snapshots[":id"].attachments[":position"].$get(
      { param: { id: String(snapshot_id), position: String(position) } },
      as,
    );
  const file = await download(0);
  expect(file.headers.get("content-length")).toBe(String(large.length));
  expect(large.equals(Buffer.from(await file.arrayBuffer()))).toBe(true);
  // One that goes while it is being sent breaks off rather than ends short.
  const going = (await download(0, await session(fakeUsers[1]))).body?.getReader();
  if (!going) throw new Error("No body");
  expect((await going.read()).value).toHaveLength(256 * 1024);
  await db.updateTable("attachments").set({ data: null }).where("position", "=", 0).execute();
  await expect(going.read()).rejects.toThrow("The file changed");
  await db.updateTable("attachments").set({ data: large }).where("position", "=", 0).execute();

  // That was 4 of the hundred.
  for (let i = 0; i < 94; i++) expect((await download(1)).status).toBe(200);
  expect((await download(0)).status).toBe(429);
  expect((await download(1)).status).toBe(200);
  expect((await download(1)).status).toBe(200);
  expect((await download(1)).status).toBe(429);
  // Reviewers open one after another.
  const reviewer = await session(fakeUsers[1]);
  for (let i = 0; i < 101; i++) expect((await download(1, reviewer)).status).toBe(200);
  vi.setSystemTime(now.getTime() + 24 * 3600_000);
  expect((await download(1)).status).toBe(200);
});

test("a snapshot shows the notice's words and links, nothing that runs or loads", async () => {
  const seeded = await college();
  const id = await program(seeded, {});
  const { snapshot_id } = await db
    .selectFrom("program_versions")
    .select("snapshot_id")
    .where("program_id", "=", id)
    .executeTakeFirstOrThrow();
  await db
    .updateTable("snapshots")
    .set({
      html: [
        "<html><head><title>标题</title><style>p{}</style></head><body>",
        '<p class="hidden" style="color:red" onclick="steal()">报名<b>截止</b></p>',
        "<script>steal()</script><img src=x onerror=steal()>",
        '<a href="files/a.pdf?x=1&amp;y=2">申请表</a>',
        '<a href="javascript:steal()">点我</a>',
        `<a href='mailto:yz@college.example"onclick="steal()'>邮箱</a>`,
        '<table><tr><td colspan="2">名额</td></tr></table>',
        "</body></html>",
      ].join(""),
    })
    .where("id", "=", snapshot_id)
    .execute();

  const res = await api.snapshots[":id"].$get({ param: { id: String(snapshot_id) } }, member);
  if (res.status !== 200) throw new Error("Snapshot failed");
  expect((await res.json()).html).toBe(
    [
      "<p>报名<b>截止</b></p>",
      `<a href="https://college.example/notices/files/a.pdf?x=1&amp;y=2" target="_blank" rel="nofollow noopener noreferrer">申请表</a>`,
      "<a>点我</a>",
      `<a href="mailto:yz@college.example&quot;onclick=&quot;steal()" target="_blank" rel="nofollow noopener noreferrer">邮箱</a>`,
      '<table><tr><td colspan="2">名额</td></tr></table>',
    ].join(""),
  );
});

test("guests and frozen accounts read a program's page and versions, but not its snapshots", async () => {
  const seeded = await college();
  const id = await program(seeded, {});
  const { snapshot_id } = await db
    .selectFrom("program_versions")
    .select("snapshot_id")
    .where("program_id", "=", id)
    .executeTakeFirstOrThrow();
  for (const url of [`/programs/${id}`, `/programs/${id}/versions`]) {
    expect((await app.request(`/api/v1${url}`)).status).toBe(200);
    expect((await app.request(`/api/v1${url}`, frozen)).status).toBe(200);
  }
  for (const url of [`/snapshots/${snapshot_id}`, `/snapshots/${snapshot_id}/attachments/0`]) {
    expect((await app.request(`/api/v1${url}`)).status).toBe(401);
    expect((await app.request(`/api/v1${url}`, frozen)).status).toBe(403);
  }
  await db.updateTable("programs").set({ deleted_at: now }).where("id", "=", id).execute();
  for (const url of [`/programs/${id}`, `/programs/${id}/versions`]) {
    expect((await app.request(`/api/v1${url}`, member)).status).toBe(404);
  }
});

// Cookie sessions write only from the site's own pages.
async function writer(profile: FakeUser) {
  const { headers } = await session(profile);
  return { headers: { ...headers, origin: env.PUBLIC_URL } };
}

async function record(
  as: { headers: Record<string, string> },
  id: number,
  stage: Stage,
  note = "",
) {
  const param = { id: String(id) };
  return api.programs[":id"].application.$put({ param, json: { stage, note } }, as);
}

async function applications(as: { headers: Record<string, string> }, stage?: Stage) {
  const res = await api.me.applications.$get({ query: stage ? { stage } : {} }, as);
  if (res.status !== 200) throw new Error("Applications failed");
  const { counts, applications: items } = await res.json();
  return {
    counts: Object.fromEntries(counts.filter((c) => c.count > 0).map((c) => [c.stage, c.count])),
    items: items.map((a) => ({ id: a.program.id, stage: a.stage, note: a.note })),
  };
}

test("one keeps records of applying, listed by deadline with counts, seen by no one else", async () => {
  const seeded = await college();
  const later = await program(seeded, { apply: until("2026-06-10") });
  const sooner = await program(seeded, { apply: until("2026-06-01") });
  const closed = await program(seeded, { apply: until("2026-05-01") });
  const me = await writer(fakeUsers[0]);
  expect((await record(me, later, "applied", " 材料还差推荐信 ")).status).toBe(204);
  expect((await record(me, sooner, "want")).status).toBe(204);
  expect((await record(me, closed, "failed")).status).toBe(204);
  expect((await record(me, later, "submitted", "导师已回复")).status).toBe(204);

  expect(await applications(me)).toEqual({
    counts: { want: 1, submitted: 1, failed: 1 },
    items: [
      { id: sooner, stage: "want", note: "" },
      { id: later, stage: "submitted", note: "导师已回复" },
      { id: closed, stage: "failed", note: "" },
    ],
  });
  // The counts stay whatever the filter.
  expect(await applications(me, "submitted")).toEqual({
    counts: { want: 1, submitted: 1, failed: 1 },
    items: [{ id: later, stage: "submitted", note: "导师已回复" }],
  });
  const other = await writer(fakeUsers[1]);
  expect(await applications(other)).toEqual({ counts: {}, items: [] });

  await record(other, later, "want");
  const param = { id: String(later) };
  expect((await api.programs[":id"].application.$delete({ param }, me)).status).toBe(204);
  expect((await applications(me)).items.map((a) => a.id)).toEqual([sooner, closed]);
  expect((await applications(other)).items).toEqual([{ id: later, stage: "want", note: "" }]);
});

test("frozen accounts can't keep records, muted ones can; what is turned down", async () => {
  const seeded = await college();
  const id = await program(seeded, { apply: until("2026-06-01") });
  const json = { stage: "want" as const, note: "" };
  const param = { id: String(id) };
  expect((await api.programs[":id"].application.$put({ param, json })).status).toBe(401);
  expect((await record(await writer(fakeUsers[5]), id, "want")).status).toBe(403);
  const muted = await writer(fakeUsers[4]);
  expect((await record(muted, id, "admitted")).status).toBe(204);

  const me = await writer(fakeUsers[0]);
  const bad = await app.request(`/api/v1/programs/${id}/application`, {
    method: "PUT",
    headers: { ...me.headers, "content-type": "application/json" },
    body: JSON.stringify({ stage: "won", note: "" }),
  });
  expect(bad.status).toBe(400);
  expect((await record(me, id, "want", "字".repeat(1001))).status).toBe(400);

  // A deleted program can't be recorded, and the records on it go unseen.
  await db.updateTable("programs").set({ deleted_at: now }).where("id", "=", id).execute();
  expect((await record(me, id, "want")).status).toBe(404);
  expect(await applications(muted)).toEqual({ counts: {}, items: [] });
});

test("a merge moves records to the program kept, keeping the later of two", async () => {
  const seeded = await college();
  const duplicate = await program(seeded, { apply: until("2026-06-01") });
  const kept = await program(seeded, { apply: until("2026-06-01") });
  const [only, newer, older] = await Promise.all(fakeUsers.slice(0, 3).map(writer));
  await record(only, duplicate, "applied", "只记在重复的上");
  await record(newer, kept, "want");
  await record(older, duplicate, "want", "早先记的");
  vi.setSystemTime(new Date(now.getTime() + 60_000));
  await record(newer, duplicate, "admitted", "后来记的");
  await record(older, kept, "excellent", "后来记的");

  const { id: userId } = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
  await db
    .transaction()
    .execute((trx) => deleteProgram(trx, duplicate, { kept_id: kept, user_id: userId }));
  expect((await applications(only)).items).toEqual([
    { id: kept, stage: "applied", note: "只记在重复的上" },
  ]);
  expect((await applications(newer)).items).toEqual([
    { id: kept, stage: "admitted", note: "后来记的" },
  ]);
  expect((await applications(older)).items).toEqual([
    { id: kept, stage: "excellent", note: "后来记的" },
  ]);
  const left = await db
    .selectFrom("applications")
    .select("program_id")
    .where("program_id", "=", duplicate)
    .execute();
  expect(left).toEqual([]);
});

// Another college of the school, crawled or with its one source paused.
async function otherCollege(seeded: Awaited<ReturnType<typeof college>>, paused = false) {
  const { school_id } = await db
    .selectFrom("colleges")
    .select("school_id")
    .where("id", "=", seeded.collegeId)
    .executeTakeFirstOrThrow();
  const { id } = await db
    .insertInto("colleges")
    .values({ school_id, name: "软件学院", kind: "college", region: "北京", directions: [] })
    .returning("id")
    .executeTakeFirstOrThrow();
  const source = await db
    .insertInto("sources")
    .values({
      college_id: id,
      url: `https://college.example/${id}`,
      unavailable_reason: paused ? "要登录" : null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { collegeId: id, sourceId: source.id };
}

async function expected(query: { cohort: string; college?: string; school?: string }) {
  const res = await api.programs.expected.$get({ query }, member);
  if (res.status !== 200) throw new Error("Expected failed");
  return (await res.json()).expected;
}

test("what a cohort hasn't put out yet is expected a year on from the earliest call before", async () => {
  const seeded = await college();
  const later = await program(seeded, {
    apply: until("2026-06-03"),
    notices: [
      { role: "result", published_on: "2026-05-01" },
      { role: "call", published_on: "2026-05-15" },
    ],
  });
  const earliest = await program(seeded, {
    apply: until("2026-07-25"),
    notices: [{ role: "call", published_on: "2026-05-12" }],
  });
  // Out already, a list being enough.
  await program(seeded, {
    kind: "pre_recommendation",
    notices: [{ role: "call", published_on: "2026-08-30" }],
  });
  await program(seeded, {
    cohort: 2028,
    kind: "pre_recommendation",
    notices: [{ role: "result", published_on: "2027-08-30" }],
  });
  const september = await program(seeded, {
    kind: "september_round",
    apply: { end: { date: "2026-09-11", mark: "before" } },
    notices: [{ role: "call", published_on: "2026-09-01" }],
  });
  await program(await otherCollege(seeded, true), {
    notices: [{ role: "call", published_on: "2026-05-02" }],
  });
  expect(later).not.toBe(earliest);

  const computing = {
    id: seeded.collegeId,
    name: "计算机学院",
    school: { name: "测试大学", logo: null },
  };
  expect(await expected({ cohort: "2028", college: String(seeded.collegeId) })).toEqual([
    {
      college: computing,
      kind: "summer_camp",
      published: { month: "2027-05", part: "mid" },
      deadline: { month: "2027-07", part: "late" },
      previous: { id: earliest, published_on: "2026-05-12", deadline: { date: "2026-07-25" } },
    },
    {
      college: computing,
      kind: "september_round",
      published: { month: "2027-09", part: "early" },
      deadline: { month: "2027-09", part: "early" },
      previous: {
        id: september,
        published_on: "2026-09-01",
        deadline: { date: "2026-09-11", mark: "before" },
      },
    },
  ]);
  // The paused college's would come first.
  const upcoming = await expected({ cohort: "2028" });
  expect(upcoming.map((e) => e.previous.id)).toEqual([earliest, september]);
  // A school's are its colleges'.
  const { school_id } = await db
    .selectFrom("colleges")
    .select("school_id")
    .where("id", "=", seeded.collegeId)
    .executeTakeFirstOrThrow();
  expect(await expected({ cohort: "2028", school: String(school_id) })).toEqual(upcoming);
  expect(await expected({ cohort: "2028", school: String(school_id + 1) })).toEqual([]);
});

async function programsFrom(url: string) {
  const res = await api.programs["by-notice"].$get({ query: { url } });
  if (res.status !== 200) throw new Error(`status ${res.status}`);
  return (await res.json()).programs.map((p) => p.id);
}

test("a notice's address finds its programs, however it was shared", async () => {
  const seeded = await college();
  const id = await program(seeded, {
    apply: until("2026-06-01"),
    notices: [{ role: "call" }, { role: "update" }],
  });
  await program(seeded, { notices: [{ role: "call" }] });
  // The later notice's, which the table doesn't link to.
  expect(await programsFrom(`http://college.example/notices/${id}-1#top`)).toEqual([id]);
  expect(await programsFrom("https://college.example/notices/none")).toEqual([]);

  // WeChat's own words are left out, but not those that say which notice.
  const byQuery = await program(seeded, { notices: [{ role: "call" }] });
  await db
    .updateTable("notices")
    .set({ url: "https://college.example/show?id=7" })
    .where("url", "=", address(byQuery, 0))
    .execute();
  const shared = "from=singlemessage&isappinstalled=0";
  expect(await programsFrom(`https://college.example/show?id=7&${shared}`)).toEqual([byQuery]);
  expect(await programsFrom(`https://college.example/show?${shared}&id=7`)).toEqual([byQuery]);
  expect(await programsFrom(`${address(id, 1)}?${shared}`)).toEqual([id]);
  expect(await programsFrom("https://college.example/show?id=8")).toEqual([]);
  // A college may itself link to what it was sent.
  await db
    .updateTable("notices")
    .set({ url: `https://college.example/show?id=9&${shared}` })
    .where("url", "=", "https://college.example/show?id=7")
    .execute();
  expect(await programsFrom(`https://college.example/show?id=9&${shared}#a`)).toEqual([byQuery]);
  expect(await programsFrom("https://college.example/show?id=9")).toEqual([byQuery]);
});

test("the table lists the earliest expected from a week ago on, for members", async () => {
  const seeded = await college();
  // A week before now is May 8th.
  await program(seeded, { cohort: 2026, notices: [{ role: "call", published_on: "2025-05-07" }] });
  await program(await otherCollege(seeded), {
    cohort: 2026,
    notices: [{ role: "call", published_on: "2025-05-08" }],
  });

  expect(await expected({ cohort: "2027" })).toMatchObject([
    {
      college: { name: "软件学院" },
      published: { month: "2026-05", part: "early" },
      deadline: null,
    },
  ]);
  // Guests and frozen accounts see the same.
  const asMember = await (
    await api.programs.expected.$get({ query: { cohort: "2027" } }, member)
  ).json();
  for (const options of [{}, frozen]) {
    const res = await api.programs.expected.$get({ query: { cohort: "2027" } }, options);
    expect(await res.json()).toEqual(asMember);
  }
});
