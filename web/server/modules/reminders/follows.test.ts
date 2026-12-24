import { testClient } from "hono/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { fakeUsers, type FakeUser } from "../../../test/fake-mousehole.ts";
import { startExtraction } from "../../../test/programs.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import { env } from "../../platform/env.ts";
import { login } from "../accounts/service.ts";
import { createCrawlerToken } from "../crawl/tokens.ts";
import { beijingDay } from "../programs/time.ts";

const v1 = testClient(app).api.v1;
const api = v1.crawler;

let crawler = { headers: {} };
let editor = { headers: {} };

async function session(profile: FakeUser) {
  const token = await login(profile, "fake", { ip: null, userAgent: "test" });
  return { headers: { cookie: `mouseclock_session=${token}`, origin: env.PUBLIC_URL } };
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now * 1000);
  crawler = { headers: { authorization: `Bearer ${await createCrawlerToken("test")}` } };
  editor = await session(fakeUsers[1]);
});

const BODY = "报名时间：2026年6月1日8:00至6月14日17:00，逾期不予受理。";
const APPLY = {
  value: {
    start: { date: "2026-06-01", time: "08:00" },
    end: { date: "2026-06-14", time: "17:00" },
  },
  evidence: [{ quote: "报名时间：2026年6月1日8:00至6月14日17:00" }],
  confidence: 0.95,
};
const now = Date.parse("2026-05-20T04:00:00Z") / 1000;

let cs = 0;
let source = 0;

afterAll(() => vi.useRealTimers());

// A college with a source whose first round read its list an hour ago, and someone following it.
beforeEach(async () => {
  vi.setSystemTime(now * 1000);
  await sql`truncate schools, follows, messages, announced_notices restart identity cascade`.execute(
    db,
  );
  const school = await db
    .insertInto("schools")
    .values({ name: "测试大学" })
    .returning("id")
    .executeTakeFirstOrThrow();
  ({ id: cs } = await db
    .insertInto("colleges")
    .values({ school_id: school.id, name: "计算机学院", kind: "college", region: "四川" })
    .returning("id")
    .executeTakeFirstOrThrow());
  source = await sourceOf(cs, "https://cs.example/tzgg.htm", true);
  const [follower] = await Promise.all(fakeUsers.slice(0, 1).map(session));
  expect(
    (await v1.colleges[":id"].follow.$put({ param: { id: String(cs) } }, follower)).status,
  ).toBe(204);
});

async function sourceOf(collegeId: number, url: string, crawledBefore: boolean) {
  const { id } = await db
    .insertInto("sources")
    .values({ college_id: collegeId, url })
    .returning("id")
    .executeTakeFirstOrThrow();
  if (crawledBefore) await round(id, now - 3600);
  return id;
}

async function round(sourceId: number, startedAt: number, failure?: "no_items") {
  const json = {
    source_id: sourceId,
    started_at: startedAt,
    finished_at: startedAt + 60,
    ...(failure ? { failure, detail: "" } : {}),
    listed: 0,
    notice_failures: [],
    usage: [],
  };
  expect((await api.runs.$post({ json }, crawler)).status).toBe(204);
}

// In a round going on: a notice first seen `ago` seconds back, put out that day unless told, with a call for
// `collegeId` in it.
async function notice(
  sourceId: number,
  url: string,
  title: string,
  ago: number,
  collegeId = cs,
  cohort = 2027,
  publishedOn: string | null = beijingDay(new Date((now - ago) * 1000)),
  extracted = true,
) {
  await db
    .updateTable("sources")
    .set({ leased_until: new Date(Date.now() + 3600_000) })
    .where("id", "=", sourceId)
    .execute();
  const { id } = await db
    .insertInto("notices")
    .values({
      source_id: sourceId,
      url,
      title,
      published_on: publishedOn,
      first_seen_at: new Date((now - ago) * 1000),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const snap = await api.notices[":id"].snapshot.$post(
    {
      param: { id: String(id) },
      json: {
        fetched_at: Math.floor(now - ago),
        html: "",
        text: BODY,
        attachments: [],
        usage: [],
      },
    },
    crawler,
  );
  if (snap.status !== 200) throw new Error(`status ${snap.status}`);
  const { snapshot_id } = await snap.json();
  if (extracted) await extract(snapshot_id, title, collegeId, cohort);
  return snapshot_id;
}

async function extract(snapshotId: number, title: string, collegeId = cs, cohort = 2027) {
  const res = await api.extractions[":id"].$put(
    {
      param: { id: String(await startExtraction(snapshotId)) },
      json: {
        programs: [
          {
            college_id: collegeId,
            cohort,
            kind: "summer_camp",
            name: title,
            role: "call",
            fields: { apply: APPLY },
          },
        ],
        usage: [],
      },
    },
    crawler,
  );
  expect(res.status).toBe(204);
}

async function messages() {
  const rows = await db
    .selectFrom("messages")
    .select(["kind", "title", "body", "link"])
    .orderBy("id")
    .execute();
  return rows.map((m) => [m.kind, m.title, m.body, m.link]);
}

test("followers hear once of a round's new notices, by college, not of those reached back for", async () => {
  // Found by the first round, which reaches back: from past years, most likely.
  await notice(source, "https://cs.example/old.htm", "去年的夏令营", 3590);
  await round(source, now - 120);
  expect(await messages()).toEqual([]);

  await notice(source, "https://cs.example/1.htm", "夏令营通知", 60);
  await round(source, now - 60);
  const [program] = await db
    .selectFrom("programs")
    .select("id")
    .where("name", "=", "夏令营通知")
    .execute();
  const one = [
    "college_news",
    "测试大学 计算机学院发布了 1 条新通知",
    "「夏令营通知」（报名）",
    `/programs/${program.id}`,
  ];
  expect(await messages()).toEqual([one]);
  expect(await db.selectFrom("messages").select("programs").execute()).toEqual([
    { programs: [program.id] },
  ]);

  // Two in a round: one message, to the college; the last round sent again tells of nothing.
  await notice(source, "https://cs.example/2.htm", "补充通知", 50);
  await notice(source, "https://cs.example/3.htm", "延期通知", 40);
  await round(source, now - 60);
  expect(await messages()).toEqual([one]);
  await round(source, now - 30);
  expect(await messages()).toEqual([
    one,
    [
      "college_news",
      "测试大学 计算机学院发布了 2 条新通知",
      "「补充通知」（报名）；「延期通知」（报名）",
      `/colleges/${cs}`,
    ],
  ]);
});

test("a round's news waits until all it brought is extracted, but for what failed", async () => {
  const today = beijingDay(new Date(now * 1000));
  const add = (n: number, title: string) =>
    notice(source, `https://cs.example/${n}.htm`, title, 60, cs, 2027, today, false);
  await round(source, now - 3600);
  const first = await add(1, "夏令营通知");
  // A lease run out isn't the round's end.
  await db
    .updateTable("sources")
    .set({ leased_until: new Date((now - 60) * 1000) })
    .where("id", "=", source)
    .execute();
  await extract(first, "夏令营通知");
  expect(await messages()).toEqual([]);
  const second = await add(2, "延期通知");
  const third = await add(3, "补充通知");
  await round(source, now - 30);
  await extract(second, "延期通知");
  expect(await messages()).toEqual([]);
  const failed = await api.extractions[":id"].$put(
    {
      param: { id: String(await startExtraction(third)) },
      json: { error: "模型调用失败", usage: [] },
    },
    crawler,
  );
  expect(failed.status).toBe(204);
  const both = "「夏令营通知」（报名）；「延期通知」（报名）";
  expect((await messages()).map((m) => m[2])).toEqual([both]);
  await extract(third, "补充通知");
  expect((await messages()).map((m) => m[2])).toEqual([both, "「补充通知」（报名）"]);
});

test("a notice seen first under another source, or in a source's first round, is no news", async () => {
  const graduate = await sourceOf(cs, "https://grad.example/tzgg.htm", true);
  await notice(graduate, "https://cs.example/1.htm", "夏令营通知", 60);
  await round(graduate, now - 30);
  await notice(source, "https://cs.example/1.htm", "夏令营通知", 30);
  await round(source, now - 10);
  // A first round that failed to read its list leaves the next the first, which ends in the same
  // second as it lists the last of its notices.
  const fresh = await sourceOf(cs, "https://new.example/tzgg.htm", false);
  await round(fresh, now - 600, "no_items");
  await notice(fresh, "https://new.example/1.htm", "往年的通知", 59.5);
  await round(fresh, now - 120);
  expect((await messages()).map((m) => m[2])).toEqual(["「夏令营通知」（报名）"]);
});

test("a past notice found again is no news once applying is over, as when read back further", async () => {
  const daysBack = (days: number) => beijingDay(new Date((now - days * 86_400) * 1000));
  await notice(source, "https://cs.example/open.htm", "还能报名的", 20, cs, 2027, daysBack(30));
  await round(source, now - 10);
  // After APPLY's deadline.
  vi.setSystemTime(Date.parse("2026-06-15T00:00:00Z"));
  await notice(source, "https://cs.example/2024.htm", "前年的", 15, cs, 2027, daysBack(30));
  await notice(source, "https://cs.example/late.htm", "晚收到的", 15, cs, 2027, daysBack(29));
  await notice(source, "https://cs.example/undated.htm", "没写日期的", 15, cs, 2027, null);
  await round(source, now - 5);
  expect((await messages()).map((m) => m[2])).toEqual([
    "「还能报名的」（报名）",
    "「晚收到的」（报名）；「没写日期的」（报名）",
  ]);
});

test("a held program is told of once a reviewer places it", async () => {
  const snap = await notice(source, "https://cs.example/1.htm", "夏令营通知", 60, cs, 2030);
  await round(source, now - 60);
  expect(await messages()).toEqual([]);
  const [item] = await db
    .selectFrom("review_items")
    .select("id")
    .where("snapshot_id", "=", snap)
    .execute();
  const res = await v1["review-items"][":id"].accept.$post(
    { param: { id: String(item.id) }, json: { college_id: cs, cohort: 2027 } },
    editor,
  );
  expect(res.status).toBe(204);
  expect((await messages()).map((m) => m[1])).toEqual(["测试大学 计算机学院发布了 1 条新通知"]);
});
