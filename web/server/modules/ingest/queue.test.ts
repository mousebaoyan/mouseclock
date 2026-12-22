import { testClient } from "hono/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { fakeUsers } from "../../../test/fake-mousehole.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import { env } from "../../platform/env.ts";
import { login } from "../accounts/service.ts";
import type { ExtractedProgram } from "./schemas.ts";
import { recordSnapshot, storeAttachmentFile } from "./service.ts";
import { createCrawlerToken } from "./tokens.ts";

const v1 = testClient(app).api.v1;
const api = v1.crawler;

let crawler = { headers: {} };
let admin = { headers: {} };

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  crawler = { headers: { authorization: `Bearer ${await createCrawlerToken("test")}` } };
  const token = await login(fakeUsers[2], "fake", { ip: null, userAgent: "test" });
  admin = { headers: { cookie: `mouseclock_session=${token}`, origin: env.PUBLIC_URL } };
});
afterAll(() => vi.useRealTimers());

// An hour into the round that starts at 18:00.
const EVENING = "2026-05-20T19:00:00+08:00";
const at = (time: string) => vi.setSystemTime(new Date(time));

let sources: number[] = [];
let colleges: number[] = [];

// Three colleges with a source each, the first two of one school.
beforeEach(async () => {
  at(EVENING);
  await sql`truncate schools restart identity cascade`.execute(db);
  const schools = await db
    .insertInto("schools")
    .values([{ name: "北辰大学" }, { name: "南山大学" }])
    .returning("id")
    .execute();
  const rows = await db
    .insertInto("colleges")
    .values(
      [0, 0, 1].map((school, i) => ({
        school_id: schools[school].id,
        name: `学院 ${i}`,
        kind: "college",
        region: "四川",
      })),
    )
    .returning("id")
    .execute();
  colleges = rows.map((row) => row.id);
  const made = await db
    .insertInto("sources")
    .values(colleges.map((id) => ({ college_id: id, url: `https://x.example/${id}` })))
    .returning("id")
    .execute();
  sources = made.map((row) => row.id);
});

async function notice(source: number, title: string) {
  const { id } = await db
    .insertInto("notices")
    .values({ source_id: source, url: `https://x.example/${title}`, title })
    .returning("id")
    .executeTakeFirstOrThrow();
  return id;
}

async function snapshot(noticeId: number, text: string, picture = false) {
  const { snapshot_id } = await recordSnapshot(noticeId, {
    fetched_at: new Date(),
    html: `<p>${text}</p>`,
    text,
    attachments: picture
      ? [
          {
            name: "海报.png",
            url: "https://x.example/p.png",
            content_type: "image/png",
            text: "拟招收100人",
            read_from_pictures: true,
          },
        ]
      : [],
    usage: [],
  });
  return snapshot_id;
}

async function take() {
  const res = await api.extractions.$post({}, crawler);
  return res.status === 200 ? res.json() : null;
}

async function finish(id: number, outcome: { programs: ExtractedProgram[] } | { error: string }) {
  const res = await api.extractions[":id"].$put(
    {
      param: { id: String(id) },
      json: { ...outcome, usage: [{ model: "llm", input_tokens: 10, output_tokens: 1 }] },
    },
    crawler,
  );
  expect(res.status).toBe(204);
}

async function taken() {
  const task = await take();
  if (!task) throw new Error("Nothing to extract");
  return task;
}

const program = (given: Partial<ExtractedProgram> = {}): ExtractedProgram => ({
  college_id: colleges[0],
  cohort: 2027,
  kind: "summer_camp",
  name: "夏令营",
  role: "call",
  fields: {},
  checked: ["no_deadline", "new"],
  ...given,
});
const field = <V>(value: V, quote: string, confidence = 0.9) => ({
  value,
  evidence: [{ quote }],
  confidence,
});

test("snapshots are handed out in the order they came, a school's one at a time", async () => {
  const [north, sameSchool, south] = sources;
  await snapshot(await notice(north, "甲"), "正文甲");
  at("2026-05-20T19:00:01+08:00");
  await snapshot(await notice(sameSchool, "乙"), "正文乙");
  at("2026-05-20T19:00:02+08:00");
  await snapshot(await notice(south, "丙"), "正文丙");

  const first = await taken();
  expect(first).toMatchObject({
    title: "甲",
    html: "<p>正文甲</p>",
    attachments: [],
    context: { colleges: [{ id: colleges[0] }, { id: colleges[1] }], programs: [] },
  });
  expect(await take()).toMatchObject({ title: "丙" });
  expect(await take()).toBeNull();
  await finish(first.id, { programs: [program()] });
  // The next of the school finds the program of the one before.
  expect(await take()).toMatchObject({
    title: "乙",
    context: { programs: [{ college_id: colleges[0], name: "夏令营" }] },
  });
});

test("one that failed is tried again in the next round, one cut short after its lease", async () => {
  const id = await snapshot(await notice(sources[0], "甲"), "正文");
  await finish((await taken()).id, { error: "模型调用失败" });
  at("2026-05-21T17:59:00+08:00");
  expect(await take()).toBeNull();
  at("2026-05-21T18:00:00+08:00");
  expect(await take()).toMatchObject({ snapshot_id: id });
  at("2026-05-21T18:59:00+08:00");
  expect(await take()).toBeNull();
  at("2026-05-21T19:00:01+08:00");
  const again = await taken();
  await finish(again.id, { programs: [] });
  // Sent twice, the failures too, each cost counts once.
  await finish(again.id, { error: "模型调用失败" });
  at("2026-05-22T18:00:00+08:00");
  expect(await take()).toBeNull();
  const calls = await db
    .selectFrom("model_calls")
    .select("id")
    .where("snapshot_id", "=", id)
    .execute();
  expect(calls).toHaveLength(2);
});

test("a picture's file, still on its way, is waited for while the round goes on", async () => {
  const waiting = async (leasedUntil: string | null) => {
    await db
      .updateTable("sources")
      .set({ leased_until: leasedUntil && new Date(leasedUntil) })
      .where("id", "=", sources[0])
      .execute();
    return take();
  };
  const id = await snapshot(await notice(sources[0], "甲"), "正文", true);
  expect(await waiting("2026-05-20T20:00:00+08:00")).toBeNull();
  // The ones after it in the school wait too, not another school's.
  at("2026-05-20T19:00:01+08:00");
  const after = await snapshot(await notice(sources[1], "丙"), "正文");
  const elsewhere = await snapshot(await notice(sources[2], "丁"), "正文");
  expect(await take()).toMatchObject({ snapshot_id: elsewhere });
  expect(await take()).toBeNull();
  const data = Buffer.from("PNG");
  await storeAttachmentFile(id, 0, data);
  const task = await waiting("2026-05-20T20:00:00+08:00");
  expect(task).toMatchObject({ attachments: [{ read_from_pictures: true, text: "拟招收100人" }] });
  const file = await api.snapshots[":id"].attachments[":position"].$get(
    { param: { id: String(id), position: "0" } },
    crawler,
  );
  expect(Buffer.from(await file.arrayBuffer())).toEqual(data);
  if (task) await finish(task.id, { programs: [] });
  const next = await taken();
  expect(next.snapshot_id).toBe(after);
  await finish(next.id, { programs: [] });

  // Cut short before it came: the round is over, and nothing brings it.
  const lost = await snapshot(await notice(sources[0], "乙"), "另一条", true);
  expect(await waiting(null)).toMatchObject({ snapshot_id: lost });
});

test("a later snapshot takes the place of the one before, whose extraction comes to nothing", async () => {
  const noticeId = await notice(sources[0], "甲");
  await snapshot(noticeId, "旧的");
  const old = await taken();
  const id = await snapshot(noticeId, "新的");
  await finish(old.id, { programs: [program()] });
  const programs = await db.selectFrom("programs").select("id").execute();
  expect(programs).toEqual([]);
  expect(await take()).toMatchObject({ snapshot_id: id });
  expect(await take()).toBeNull();
});

test("a snapshot an admin has extracted again says what it says then", async () => {
  const noticeId = await notice(sources[0], "甲");
  const id = await snapshot(noticeId, "招收100人，6月1日前后截止，费用自理。");
  const unresolved = [
    { field: "apply.end" as const, text: "6月1日前后", evidence: [{ quote: "6月1日前后截止" }] },
  ];
  await finish((await taken()).id, {
    programs: [
      program({
        fields: { quota: field("1000 人", "招收100人"), majors: field(["软件"], "没有的话") },
        unresolved_dates: unresolved,
      }),
      program({ college_id: 9999 }),
    ],
  });
  const pending = async () => {
    const rows = await db
      .selectFrom("review_items")
      .select("reason")
      .where("snapshot_id", "=", id)
      .where("status", "=", "pending")
      .orderBy("reason")
      .execute();
    return rows.map((row) => row.reason);
  };
  expect(await pending()).toEqual(["evidence_not_found", "unknown_college", "unparsed_date"]);

  // At once, though its round hasn't come around.
  await finish((await failAgain(id)).id, {
    programs: [program({ fields: { quota: field("100 人", "招收100人") } })],
  });
  expect(await pending()).toEqual([]);
  const programs = await db.selectFrom("programs").select(["id", "fields"]).execute();
  expect(programs).toMatchObject([{ fields: { quota: { value: "100 人" } } }]);
  const versions = await db
    .selectFrom("program_versions")
    .select(["number", "changes"])
    .where("program_id", "=", programs[0].id)
    .execute();
  expect(versions).toEqual([{ number: 1, changes: ["quota"] }]);

  // Asked for while it is under way, that one comes to nothing and it is taken again.
  at("2026-05-20T19:20:00+08:00");
  expect((await requeue(id)).status).toBe(204);
  const old = await taken();
  at("2026-05-20T19:21:00+08:00");
  expect((await requeue(id)).status).toBe(204);
  await finish(old.id, { programs: [program({ fields: { quota: field("1 人", "招收100人") } })] });
  expect(await db.selectFrom("programs").select(["id", "fields"]).execute()).toEqual(programs);
  expect(await take()).toMatchObject({ snapshot_id: id });

  await snapshot(noticeId, "正文改了");
  expect((await requeue(id)).status).toBe(409);
  expect((await requeue(id + 999)).status).toBe(404);
});

function requeue(snapshotId: number) {
  return v1.snapshots[":id"].extraction.$post({ param: { id: String(snapshotId) } }, admin);
}

// Asked for again, failed, and asked for once more: what it is taken for then.
async function failAgain(id: number) {
  expect((await requeue(id)).status).toBe(204);
  await finish((await taken()).id, { error: "模型调用失败" });
  expect(await take()).toBeNull();
  at("2026-05-20T19:10:00+08:00");
  expect((await requeue(id)).status).toBe(204);
  return taken();
}
