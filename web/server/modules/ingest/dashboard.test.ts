import { testClient } from "hono/testing";
import { beforeAll, expect, test } from "vitest";
import { fakeUsers } from "../../../test/fake-mousehole.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import { env } from "../../platform/env.ts";
import { login } from "../accounts/service.ts";

const crawlRuns = testClient(app).api.v1["crawl-runs"];

let member = { headers: {} };

beforeAll(async () => {
  const token = await login(fakeUsers[0], "fake", { ip: null, userAgent: "test" });
  member = { headers: { cookie: `mouseclock_session=${token}`, origin: env.PUBLIC_URL } };
});

// Beijing time, as the dashboard counts days.
const at = (time: string) => new Date(`${time}+08:00`);

async function source(name: string) {
  const school = await db
    .insertInto("schools")
    .values({ name })
    .returning("id")
    .executeTakeFirstOrThrow();
  const college = await db
    .insertInto("colleges")
    .values({ school_id: school.id, name: "计算机学院", kind: "college", region: "四川" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const { id } = await db
    .insertInto("sources")
    .values({ college_id: college.id, url: `https://${name}/tzgg.htm` })
    .returning("id")
    .executeTakeFirstOrThrow();
  return id;
}

async function run(
  sourceId: number,
  time: string,
  outcome: {
    failure?: "http_status";
    new_count?: number;
    notice_failures?: number;
    attachment_failures?: number;
    attachment_failure_count?: number;
  } = {},
) {
  const { id } = await db
    .insertInto("crawl_runs")
    .values({
      source_id: sourceId,
      started_at: at(time),
      finished_at: new Date(at(time).getTime() + 60_000),
      failure: outcome.failure ?? null,
      detail: outcome.failure ? "HTTP 403" : "",
      listed: outcome.failure ? 0 : 20,
      notice_failures: JSON.stringify(
        Array.from({ length: outcome.notice_failures ?? 0 }, (_, i) => ({
          url: `https://x.edu.cn/${i}.htm`,
          failure: "timeout",
        })),
      ),
      attachment_failure_count: outcome.attachment_failure_count ?? 0,
      attachment_failures: JSON.stringify(
        Array.from({ length: outcome.attachment_failures ?? 0 }, (_, i) => ({
          notice_url: "https://x.edu.cn/1.htm",
          url: `https://x.edu.cn/${i}.pdf`,
          failure: "download_failed",
          detail: "HTTP 403",
        })),
      ),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  for (let i = 0; i < (outcome.new_count ?? 0); i++) await notice(sourceId, "通知", { run_id: id });
  return id;
}

let notices = 0;
// With its snapshot waiting for extraction, which it returns.
async function notice(
  sourceId: number,
  title: string,
  given: { url?: string; run_id?: number; first_seen_at?: Date } = {},
) {
  const { id } = await db
    .insertInto("notices")
    .values({
      source_id: sourceId,
      url: `https://x.edu.cn/notices/${++notices}.htm`,
      title,
      ...given,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const snapshot = await db
    .insertInto("snapshots")
    .values({ notice_id: id, fetched_at: new Date(), html: "", text: "", queued_at: new Date() })
    .returning("id")
    .executeTakeFirstOrThrow();
  return snapshot.id;
}

function noticeFirstSeen(sourceId: number, time: string) {
  return notice(sourceId, "通知", { first_seen_at: at(time) });
}

async function day(query: Parameters<typeof crawlRuns.$get>[0]["query"]) {
  const res = await crawlRuns.$get({ query }, member);
  if (res.status !== 200) throw new Error(`status ${res.status}`);
  return res.json();
}

test("a day lists the sources crawled on it, those failing or gone quiet first", async () => {
  const [failing, quiet, fine, later] = await Promise.all([
    source("failing.edu.cn"),
    source("quiet.edu.cn"),
    source("fine.edu.cn"),
    source("later.edu.cn"),
  ]);
  // The day before in Beijing, though the same day in UTC: a round of its own, yet one of the
  // two latest.
  await run(failing, "2026-07-09T23:30:00", { failure: "http_status" });
  await run(failing, "2026-07-10T00:30:00", { failure: "http_status" });
  await noticeFirstSeen(failing, "2026-07-01T10:00:00");
  await run(quiet, "2026-07-10T08:00:00");
  await noticeFirstSeen(quiet, "2026-06-01T10:00:00");
  // The crawler lists the first attachments not read and counts them all.
  await run(fine, "2026-07-10T08:00:00", {
    notice_failures: 25,
    attachment_failures: 21,
    attachment_failure_count: 300,
  });
  await run(fine, "2026-07-10T12:00:00");
  await noticeFirstSeen(fine, "2026-07-10T08:01:00");
  await run(later, "2026-07-11T08:00:00");
  // Seen after the day: it doesn't count for the day.
  await noticeFirstSeen(quiet, "2026-07-11T08:01:00");

  await db
    .insertInto("model_calls")
    .values([
      {
        purpose: "screening",
        source_id: fine,
        model: "semif",
        input_tokens: 100,
        output_tokens: 1,
        created_at: at("2026-07-10T08:00:30"),
      },
      {
        purpose: "screening",
        source_id: fine,
        model: "semif",
        input_tokens: 200,
        output_tokens: 2,
        created_at: at("2026-07-10T12:00:30"),
      },
      {
        purpose: "extraction",
        source_id: fine,
        model: "llm",
        input_tokens: 3000,
        output_tokens: 400,
        created_at: at("2026-07-10T12:01:00"),
      },
      {
        purpose: "probe",
        model: "llm",
        input_tokens: 5000,
        output_tokens: 600,
        created_at: at("2026-07-10T15:00:00"),
      },
      {
        purpose: "screening",
        source_id: later,
        model: "semif",
        input_tokens: 100,
        output_tokens: 1,
        created_at: at("2026-07-11T08:00:30"),
      },
    ])
    .execute();
  await db
    .insertInto("crawler_tokens")
    .values({ name: "a", token_hash: Buffer.from("a"), last_seen_at: at("2026-07-10T16:00:00") })
    .execute();

  const result = await day({ date: "2026-07-10" });
  expect(result.items.map((s) => [s.id, s.failing, s.stale])).toEqual([
    [failing, true, false],
    [quiet, false, true],
    [fine, false, false],
  ]);
  expect(result).toMatchObject({ failing: 1, stale: 1, total: 3, date: "2026-07-10" });
  expect(result.crawler_seen_at).toBe(at("2026-07-10T16:00:00").getTime() / 1000);
  expect(result.usage).toEqual([
    { purpose: "extraction", model: "llm", calls: 1, input_tokens: 3000, output_tokens: 400 },
    { purpose: "probe", model: "llm", calls: 1, input_tokens: 5000, output_tokens: 600 },
    { purpose: "screening", model: "semif", calls: 2, input_tokens: 300, output_tokens: 3 },
  ]);

  const [first, second] = result.items[2].runs;
  expect(first.notice_failures).toHaveLength(20);
  expect(first.notice_failure_count).toBe(25);
  expect(first.attachment_failures).toHaveLength(20);
  expect(first.attachment_failures[0]).toEqual({
    notice_url: "https://x.edu.cn/1.htm",
    url: "https://x.edu.cn/0.pdf",
    failure: "download_failed",
    detail: "HTTP 403",
    notice_title: null,
  });
  expect(first.attachment_failure_count).toBe(300);
  expect(second.attachment_failure_count).toBe(0);
  expect(second.started_at).toBe(at("2026-07-10T12:00:00").getTime() / 1000);
  expect(result.items[2].usage).toEqual({ input_tokens: 3300, output_tokens: 403 });
  expect(result.items[0].runs).toHaveLength(1);
  expect(result.items[0].usage).toEqual({ input_tokens: 0, output_tokens: 0 });

  // Out of the busy months nothing is flagged for being quiet; one source can be asked for.
  await run(quiet, "2026-10-10T08:00:00");
  expect((await day({ date: "2026-10-10" })).items.map((s) => s.stale)).toEqual([false]);
  expect(
    (await day({ date: "2026-07-10", source_id: String(fine) })).items.map((s) => s.id),
  ).toEqual([fine]);
});

test("a day's sources can be searched, picked by how they went and sorted", async () => {
  // One after another, so their ids, which break ties, go in this order.
  const broken = await source("broken.edu.cn");
  const missed = await source("missed.edu.cn");
  const busy = await source("busy.edu.cn");
  const calm = await source("calm.edu.cn");
  await db
    .updateTable("schools")
    .set({ short_names: ["忙大"] })
    .where("name", "=", "busy.edu.cn")
    .execute();
  await db.updateTable("sources").set({ section: "研招通知" }).where("id", "=", missed).execute();
  await run(broken, "2026-10-20T08:00:00", { failure: "http_status" });
  await run(broken, "2026-10-20T12:00:00", { failure: "http_status" });
  await run(missed, "2026-10-20T08:00:00", { new_count: 3, notice_failures: 1 });
  await run(busy, "2026-10-20T08:00:00", { new_count: 5 });
  await run(calm, "2026-10-20T08:00:00");
  await db
    .insertInto("model_calls")
    .values([
      {
        purpose: "screening",
        source_id: busy,
        model: "semif",
        input_tokens: 900,
        output_tokens: 100,
        created_at: at("2026-10-20T08:00:30"),
      },
      {
        purpose: "screening",
        source_id: missed,
        model: "semif",
        input_tokens: 9,
        output_tokens: 1,
        created_at: at("2026-10-20T08:00:30"),
      },
    ])
    .execute();

  const ids = async (query: Omit<Parameters<typeof day>[0], "date">) =>
    (await day({ date: "2026-10-20", ...query })).items.map((s) => s.id);
  // Each status counts under the search, whichever is picked.
  const counts = { crawled: 4, failing: 1, stale: 0, failed: 2, new: 2 };
  expect(await day({ date: "2026-10-20" })).toMatchObject({ ...counts, total: 4 });
  expect(await day({ date: "2026-10-20", status: "new" })).toMatchObject({ ...counts, total: 2 });
  expect(await ids({ status: "failing" })).toEqual([broken]);
  expect(await ids({ status: "failed" })).toEqual([broken, missed]);
  expect(await ids({ status: "new" })).toEqual([missed, busy]);
  // By a school's short name, a section, or the address.
  expect(await ids({ q: "忙大" })).toEqual([busy]);
  expect(await ids({ q: "研招" })).toEqual([missed]);
  expect(await ids({ q: "calm.edu" })).toEqual([calm]);
  expect(await day({ date: "2026-10-20", q: "研招" })).toMatchObject({ crawled: 1, failed: 1 });
  // Ties keep the usual order, the failing first.
  expect(await ids({ sort: "new" })).toEqual([busy, missed, broken, calm]);
  expect(await ids({ sort: "usage" })).toEqual([busy, missed, broken, calm]);
});

test("a source lists what each round found and what couldn't be fetched or extracted", async () => {
  const id = await source("rounds.edu.cn");
  const first = await run(id, "2026-08-10T08:00:00", { new_count: 21, notice_failures: 1 });
  const second = await run(id, "2026-08-10T12:00:00");
  const camp = await notice(id, "夏令营通知", { run_id: second });
  await notice(id, "没抓成的通知", { url: "https://x.edu.cn/0.htm" });
  // Its round not reported yet.
  await notice(id, "还在抓的通知");
  const extraction = async (time: string, error: string | null) =>
    db
      .insertInto("extractions")
      .values({
        snapshot_id: camp,
        started_at: at(time),
        finished_at: at(time),
        error,
      })
      .execute();
  await extraction("2026-08-10T12:01:00", "模型调用失败");

  const query = { date: "2026-08-10", source_id: String(id) };
  const [listed] = (await day({ ...query, status: "failed" })).items;
  expect(listed.runs.map((r) => [r.id, r.new_count, r.useful_count, r.new_notices.length])).toEqual(
    [
      [first, 21, 0, 20],
      [second, 1, 0, 1],
    ],
  );
  expect(listed.runs[0].notice_failures).toEqual([
    { url: "https://x.edu.cn/0.htm", failure: "timeout", title: "没抓成的通知" },
  ]);
  expect(listed.runs[1].new_notices).toMatchObject([
    { title: "夏令营通知", waiting: true, programs: [] },
  ]);
  expect(listed.extraction_failure_count).toBe(1);
  expect(listed.extraction_failures).toEqual([
    { snapshot_id: camp, title: "夏令营通知", error: "模型调用失败" },
  ]);
  // Extracted later that day, it failed no more.
  await extraction("2026-08-10T13:00:00", null);
  expect((await day(query)).items[0].extraction_failures).toEqual([]);
  // Asked for again before the next day's round, it failed.
  await extraction("2026-08-11T09:00:00", "模型调用失败");
  const [next] = (await day({ ...query, date: "2026-08-11", status: "failed" })).items;
  expect(next).toMatchObject({ runs: [], extraction_failures: [{ snapshot_id: camp }] });
});

test("only members see the dashboard", async () => {
  expect((await crawlRuns.$get({ query: {} })).status).toBe(401);
  const res = await crawlRuns.$get({ query: {} }, member);
  expect(res.status).toBe(200);
});
