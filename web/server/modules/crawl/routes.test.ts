import { testClient } from "hono/testing";
import { beforeAll, expect, test } from "vitest";
import { startExtraction } from "../../../test/programs.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import type { AttachmentFailureKind } from "../programs/schemas.ts";
import type { ExtractedProgram } from "./schemas.ts";
import { finishExtraction } from "./queue.ts";
import { storeAttachmentFile, takeWork } from "./service.ts";
import { createCrawlerToken } from "./tokens.ts";

const api = testClient(app).api.v1.crawler;

let crawler = { headers: {} };

beforeAll(async () => {
  crawler = { headers: { authorization: `Bearer ${await createCrawlerToken("test")}` } };
});

async function newSource(host: string) {
  const school = await db
    .insertInto("schools")
    .values({ name: host })
    .returning("id")
    .executeTakeFirstOrThrow();
  const college = await db
    .insertInto("colleges")
    .values({ school_id: school.id, name: "计算机学院", kind: "college", region: "四川" })
    .returning("id")
    .executeTakeFirstOrThrow();
  return db
    .insertInto("sources")
    .values({ college_id: college.id, url: `https://${host}/tzgg.htm` })
    .returning("id")
    .executeTakeFirstOrThrow();
}

async function work() {
  const res = await api.work.$get({}, crawler);
  if (res.status !== 200) throw new Error(`status ${res.status}`);
  return res.json();
}

async function list(sourceId: number, items: { url: string; title: string }[]) {
  const res = await api.sources[":id"].listing.$post(
    { param: { id: String(sourceId) }, json: { items } },
    crawler,
  );
  if (res.status !== 200) throw new Error(`status ${res.status}`);
  return res.json();
}

async function snapshot(noticeId: number, attachmentText?: string, readFromPictures = false) {
  const res = await api.notices[":id"].snapshot.$post(
    {
      param: { id: String(noticeId) },
      json: {
        fetched_at: 1780000000,
        html: "<p>正文</p>",
        text: "正文",
        usage: [],
        attachments:
          attachmentText === undefined
            ? []
            : [
                {
                  name: "申请表.docx",
                  url: "https://x.edu.cn/f.docx",
                  content_type: "x",
                  text: attachmentText,
                  read_from_pictures: readFromPictures,
                },
              ],
      },
    },
    crawler,
  );
  if (res.status !== 200) throw new Error(`status ${res.status}`);
  return res.json();
}

test("only a valid crawler token gets in", async () => {
  const res = await api.work.$get({}, { headers: { authorization: "Bearer nope" } });
  expect(res.status).toBe(401);
});

test("a due source is handed out once until its round is reported, its failed calls once", async () => {
  const source = await newSource("a.edu.cn");
  const handedOut = async () => (await work()).sources.filter((s) => s.id === source.id);
  expect(await handedOut()).toMatchObject([{ backfill: true }]);
  expect(await handedOut()).toEqual([]);

  const now = Math.floor(Date.now() / 1000);
  const json = {
    source_id: source.id,
    started_at: now - 60,
    finished_at: now,
    listed: 0,
    notice_failures: [],
    usage: [
      { purpose: "screening" as const, model: "SemIf", input_tokens: 30, output_tokens: 1 },
      {
        purpose: "extraction" as const,
        model: "deepseek-flash",
        input_tokens: 9,
        output_tokens: 2,
      },
    ],
  };
  expect((await api.runs.$post({ json }, crawler)).status).toBe(204);
  expect((await api.runs.$post({ json }, crawler)).status).toBe(204);
  const runs = await db
    .selectFrom("crawl_runs")
    .select("id")
    .where("source_id", "=", source.id)
    .execute();
  expect(runs).toHaveLength(1);
  const calls = await db
    .selectFrom("model_calls")
    .select(["purpose", "snapshot_id", "input_tokens"])
    .where("source_id", "=", source.id)
    .orderBy("id")
    .execute();
  expect(calls).toEqual([
    { purpose: "screening", snapshot_id: null, input_tokens: 30 },
    { purpose: "extraction", snapshot_id: null, input_tokens: 9 },
  ]);
  expect(await handedOut()).toEqual([]);

  await db
    .updateTable("sources")
    .set({ crawled_at: new Date(Date.now() - 25 * 3600_000) })
    .where("id", "=", source.id)
    .execute();
  expect(await handedOut()).toMatchObject([{ backfill: false }]);
});

test("what a round cut short found counts for the next one reported", async () => {
  const source = await newSource("cut.edu.cn");
  const now = Math.floor(Date.now() / 1000);
  const report = async (startedAt: number, failure?: "timeout") => {
    const json = {
      source_id: source.id,
      started_at: startedAt,
      finished_at: startedAt + 30,
      ...(failure && { failure }),
      listed: 0,
      notice_failures: [],
      usage: [],
    };
    expect((await api.runs.$post({ json }, crawler)).status).toBe(204);
  };
  await list(source.id, [{ url: "https://cut.edu.cn/1.htm", title: "夏令营通知" }]);
  await report(now - 120, "timeout");
  await list(source.id, [{ url: "https://cut.edu.cn/2.htm", title: "推免通知" }]);
  await report(now - 60);
  await report(now);
  const runs = await db
    .selectFrom("crawl_runs")
    .select((eb) => [
      eb
        .selectFrom("notices")
        .select((n) => n.fn.countAll<number>().as("found"))
        .whereRef("notices.run_id", "=", "crawl_runs.id")
        .as("found"),
    ])
    .where("source_id", "=", source.id)
    .orderBy("started_at")
    .execute();
  expect(runs.map((run) => run.found)).toEqual([0, 2, 0]);
});

test("a round that couldn't read its list leaves reading back to the next", async () => {
  const source = await newSource("back.edu.cn");
  const handedOut = async () => (await work()).sources.filter((s) => s.id === source.id);
  const now = Math.floor(Date.now() / 1000);
  const report = async (startedAt: number, failure?: "http_status") => {
    const json = {
      source_id: source.id,
      started_at: startedAt,
      finished_at: startedAt + 30,
      ...(failure && { failure, detail: "500" }),
      listed: 0,
      notice_failures: [],
      usage: [],
    };
    expect((await api.runs.$post({ json }, crawler)).status).toBe(204);
    await db
      .updateTable("sources")
      .set({ crawled_at: new Date(Date.now() - 25 * 3600_000) })
      .where("id", "=", source.id)
      .execute();
  };
  expect(await handedOut()).toMatchObject([{ backfill: true }]);
  await report(now - 120, "http_status");
  expect(await handedOut()).toMatchObject([{ backfill: true }]);
  await report(now - 60);
  expect(await handedOut()).toMatchObject([{ backfill: false }]);
});

test("a probe is handed out once and a resent report changes nothing", async () => {
  const admin = await db
    .insertInto("users")
    .values({
      mousehole_id: 1,
      display_name: "管理员",
      level: 3,
      role: "admin",
      frozen: false,
      muted: false,
      mousehole_token: "t",
      synced_at: new Date(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const probe = await db
    .insertInto("source_probes")
    .values({ url: "https://p.edu.cn/tzgg.htm", browser: false, requested_by: admin.id })
    .returning("id")
    .executeTakeFirstOrThrow();
  const handedOut = async () => (await work()).probes.filter((p) => p.id === probe.id);
  expect(await handedOut()).toEqual([
    { id: probe.id, url: "https://p.edu.cn/tzgg.htm", browser: false, config: null },
  ]);
  expect(await handedOut()).toEqual([]);

  const report = (title: string) =>
    api.probes[":id"].$post(
      {
        param: { id: String(probe.id) },
        json: {
          items: [{ url: "https://p.edu.cn/1.htm", title }],
          usage: [{ model: "m", input_tokens: 100, output_tokens: 10 }],
        },
      },
      crawler,
    );
  expect((await report("夏令营通知")).status).toBe(204);
  expect((await report("另一份")).status).toBe(204);
  const row = await db
    .selectFrom("source_probes")
    .select(["items", "finished_at", "leased_until"])
    .where("id", "=", probe.id)
    .executeTakeFirstOrThrow();
  expect(row).toMatchObject({
    items: [{ url: "https://p.edu.cn/1.htm", title: "夏令营通知" }],
    leased_until: null,
  });
  expect(row.finished_at).not.toBeNull();
  const calls = await db
    .selectFrom("model_calls")
    .select("id")
    .where("probe_id", "=", probe.id)
    .execute();
  expect(calls).toHaveLength(1);
  expect(await handedOut()).toEqual([]);

  const missing = await api.probes[":id"].$post(
    { param: { id: String(probe.id + 1000) }, json: { items: [], usage: [] } },
    crawler,
  );
  expect(missing.status).toBe(404);
});

test("listing again finds nothing new and hands back what is unfinished", async () => {
  const source = await newSource("b.edu.cn");
  const items = [
    { url: "https://b.edu.cn/1.htm", title: "夏令营通知", published_on: "2026-05-19" },
    { url: "https://b.edu.cn/2.htm", title: "运动会通知" },
  ];
  expect((await list(source.id, items)).pending).toMatchObject([
    { step: "screen" },
    { step: "screen" },
  ]);
  const { pending } = await list(source.id, items);
  const [camp, games] = pending;
  expect(pending).toHaveLength(2);

  const screening = await api.sources[":id"].screening.$post(
    {
      param: { id: String(source.id) },
      json: {
        results: [
          { notice_id: camp.id, score: 0.9, screened_in: true },
          { notice_id: games.id, score: 0.1, screened_in: false },
        ],
        usage: [{ model: "judge", input_tokens: 40, output_tokens: 2 }],
      },
    },
    crawler,
  );
  expect(screening.status).toBe(204);
  expect(await list(source.id, items)).toEqual({ pending: [{ ...camp, step: "fetch" }] });

  await snapshot(camp.id);
  expect(await list(source.id, items)).toEqual({ pending: [] });
});

test("a renamed notice takes the new name, screened again if screening kept it out", async () => {
  const source = await newSource("rename.edu.cn");
  const items = [
    { url: "https://rename.edu.cn/1.htm", title: "27" },
    { url: "https://rename.edu.cn/2.htm", title: "推免生报名通知 摘要" },
  ];
  const [out, kept] = (await list(source.id, items)).pending;
  const screening = await api.sources[":id"].screening.$post(
    {
      param: { id: String(source.id) },
      json: {
        results: [
          { notice_id: out.id, score: 0.1, screened_in: false },
          { notice_id: kept.id, score: 0.9, screened_in: true },
        ],
        usage: [],
      },
    },
    crawler,
  );
  expect(screening.status).toBe(204);
  expect(await list(source.id, items)).toEqual({
    pending: [{ ...kept, step: "fetch" }],
  });

  const renamed = [
    { ...items[0], title: "2027年推免生考核及录取办法" },
    { ...items[1], title: "推免生报名通知" },
  ];
  expect(await list(source.id, renamed)).toEqual({
    pending: [
      { ...out, title: renamed[0].title, step: "screen" },
      { ...kept, title: renamed[1].title, step: "fetch" },
    ],
  });
});

test("a page listed over http one day and https the next is one notice", async () => {
  const source = await newSource("scheme.edu.cn");
  const { pending } = await list(source.id, [
    { url: "http://scheme.edu.cn/1.htm", title: "推免通知" },
  ]);
  expect(
    await list(source.id, [{ url: "https://scheme.edu.cn/1.htm", title: "推免通知（更新）" }]),
  ).toEqual({ pending: [{ ...pending[0], title: "推免通知（更新）" }] });

  // Listed both ways at once, the first is the one.
  const both = await list(source.id, [
    { url: "https://scheme.edu.cn/2.htm", title: "夏令营通知" },
    { url: "http://scheme.edu.cn/2.htm", title: "夏令营通知" },
  ]);
  expect(both.pending.map((notice) => notice.url)).toEqual([
    "http://scheme.edu.cn/1.htm",
    "https://scheme.edu.cn/2.htm",
  ]);
});

test("a listing hands back the earliest published first, though a page shows the latest first", async () => {
  const source = await newSource("order.edu.cn");
  const items = [
    { url: "https://order.edu.cn/3.htm", title: "复试名单", published_on: "2026-09-20" },
    { url: "https://order.edu.cn/x.htm", title: "通知" },
    { url: "https://order.edu.cn/2.htm", title: "延期通知", published_on: "2026-06-10" },
    { url: "https://order.edu.cn/1.htm", title: "夏令营通知", published_on: "2026-05-19" },
  ];
  const { pending } = await list(source.id, items);
  expect(pending.map((notice) => notice.url)).toEqual([
    "https://order.edu.cn/1.htm",
    "https://order.edu.cn/2.htm",
    "https://order.edu.cn/3.htm",
    "https://order.edu.cn/x.htm",
  ]);
});

test("the same words make no new snapshot, changed attachment text or its reading does", async () => {
  const source = await newSource("c.edu.cn");
  const { pending } = await list(source.id, [{ url: "https://c.edu.cn/1.htm", title: "推免通知" }]);
  const noticeId = pending[0].id;

  const first = await snapshot(noticeId, "9 月22 日前交表");
  expect(first).toMatchObject({ missing_files: [0] });
  // Read by another version of the library, which puts the spaces elsewhere.
  expect(await snapshot(noticeId, "9 月 22 日前\n交表")).toEqual(first);
  const changed = await snapshot(noticeId, "6-11 7:00 前交新表");
  expect(changed.snapshot_id).not.toBe(first.snapshot_id);
  // Only the space moved, and with it the deadline.
  const moved = await snapshot(noticeId, "6-1 17:00 前交新表");
  expect(moved.snapshot_id).not.toBe(changed.snapshot_id);
  const table = await snapshot(noticeId, "计算机\t10");
  const shifted = await snapshot(noticeId, "计算机\t\t10");
  expect(shifted.snapshot_id).not.toBe(table.snapshot_id);
  // The same words, read from a scan this time.
  expect((await snapshot(noticeId, "计算机\t\t10", true)).snapshot_id).not.toBe(
    shifted.snapshot_id,
  );
});

async function stored(snapshotId: number) {
  return db
    .selectFrom("attachments")
    .select(["text", "read_from_pictures", "failure", "detail", "data"])
    .where("snapshot_id", "=", snapshotId)
    .orderBy("position")
    .execute();
}

test("an attachment not read says why, and a snapshot is new when that changes", async () => {
  const source = await newSource("c2.edu.cn");
  const { pending } = await list(source.id, [
    { url: "https://c2.edu.cn/1.htm", title: "推免通知" },
  ]);
  const noticeId = pending[0].id;
  type Outcome =
    | { text: string; read_from_pictures: boolean }
    | { failure: AttachmentFailureKind; detail?: string };
  const pdf = (file: string, outcome: Outcome) => ({
    name: `${file}.pdf`,
    url: `https://c2.edu.cn/${file}.pdf`,
    content_type: "application/pdf",
    ...outcome,
  });
  const post = async (...attachments: ReturnType<typeof pdf>[]) => {
    const res = await api.notices[":id"].snapshot.$post(
      {
        param: { id: String(noticeId) },
        json: { fetched_at: 1780000000, html: "<p>正文</p>", text: "正文", attachments, usage: [] },
      },
      crawler,
    );
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    return res.json();
  };

  const forbidden = await post(pdf("j", { failure: "download_failed", detail: "HTTP 403" }));
  expect(await stored(forbidden.snapshot_id)).toEqual([
    {
      text: "",
      read_from_pictures: false,
      failure: "download_failed",
      detail: "HTTP 403",
      data: null,
    },
  ]);
  // Why it failed this time doesn't change what the snapshot has.
  expect(await post(pdf("j", { failure: "download_failed", detail: "请求超时" }))).toEqual(
    forbidden,
  );
  const broken = await post(pdf("j", { failure: "unreadable", detail: "PdfReadError" }));
  expect(broken.snapshot_id).not.toBe(forbidden.snapshot_id);
  // The broken file is kept, for people to open themselves.
  expect(broken.missing_files).toEqual([0]);
  const read = await post(pdf("j", { text: "", read_from_pictures: false }));
  expect(read.snapshot_id).not.toBe(broken.snapshot_id);
  expect(await stored(read.snapshot_id)).toMatchObject([{ failure: null, detail: "" }]);

  // Another file failing alike, or the same ones in another order, is another snapshot: the file
  // uploaded for a position goes with its address.
  const other = await post(pdf("k", { text: "", read_from_pictures: false }));
  expect(other.snapshot_id).not.toBe(read.snapshot_id);
  const unread = { failure: "too_large" as const };
  const both = await post(pdf("j", unread), pdf("k", unread));
  const swapped = await post(pdf("k", unread), pdf("j", unread));
  expect(swapped.snapshot_id).not.toBe(both.snapshot_id);
});

test("a file read before keeps its reading while it won't download", async () => {
  const source = await newSource("flaky.edu.cn");
  const { pending } = await list(source.id, [
    { url: "https://flaky.edu.cn/1.htm", title: "推免通知" },
  ]);
  const post = async (
    url: string,
    outcome:
      | { text: string; read_from_pictures: boolean }
      | { failure: "download_failed"; detail: string },
  ) => {
    const res = await api.notices[":id"].snapshot.$post(
      {
        param: { id: String(pending[0].id) },
        json: {
          fetched_at: 1780000000,
          html: "<p>正文</p>",
          text: "正文",
          attachments: [{ name: "细则.png", url, content_type: "image/png", ...outcome }],
          usage: [],
        },
      },
      crawler,
    );
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    return res.json();
  };
  const read = { text: "9月11日截止", read_from_pictures: true };
  const timeout = { failure: "download_failed" as const, detail: "请求超时" };

  const unread = await post("https://flaky.edu.cn/a.png", timeout);
  const first = await post("https://flaky.edu.cn/a.png", read);
  expect(first.snapshot_id).not.toBe(unread.snapshot_id);
  expect(await post("https://flaky.edu.cn/a.png", timeout)).toEqual(first);
  // Over http, not https, it is the same file.
  expect(await post("http://flaky.edu.cn/a.png", read)).toEqual(first);
});

async function extract(snapshotId: number, programs: ExtractedProgram[]) {
  await finishExtraction(await startExtraction(snapshotId), { programs, usage: [] });
}

async function collegeOf(sourceId: number) {
  const source = await db
    .selectFrom("sources")
    .select("college_id")
    .where("id", "=", sourceId)
    .executeTakeFirstOrThrow();
  return source.college_id;
}

test("files stay with snapshots programs came from or that went to review, not the rest", async () => {
  const source = await newSource("f.edu.cn");
  const [camp, held, news] = ["camp", "held", "news"].map((n) => `https://f.edu.cn/${n}.htm`);
  const { pending } = await list(
    source.id,
    [camp, held, news].map((url) => ({ url, title: "夏令营" })),
  );
  const post = async (url: string) => {
    const res = await api.notices[":id"].snapshot.$post(
      {
        param: { id: String(pending.find((n) => n.url === url)?.id) },
        json: {
          fetched_at: 1780000000,
          html: "<p>正文</p>",
          text: "正文",
          usage: [],
          attachments: [
            {
              name: "简章.pdf",
              url: "https://f.edu.cn/a.pdf",
              content_type: "application/pdf",
              text: "简章",
              read_from_pictures: false,
            },
            {
              name: "表.pdf",
              url: "https://f.edu.cn/b.pdf",
              content_type: "application/pdf",
              failure: "unreadable",
              detail: "PdfReadError",
            },
          ],
        },
      },
      crawler,
    );
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    return res.json();
  };
  const snapshots = [];
  for (const url of [camp, held, news]) {
    const posted = await post(url);
    // The broken file goes too, for people to open themselves.
    expect(posted.missing_files).toEqual([0, 1]);
    await storeAttachmentFile(posted.snapshot_id, 0, Buffer.from("%PDF"));
    snapshots.push(posted);
  }
  const [called, unplaced, about] = snapshots;
  const deadline = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);
  const program: ExtractedProgram = {
    college_id: await collegeOf(source.id),
    cohort: Number(deadline.slice(0, 4)) + 1,
    kind: "summer_camp",
    name: "夏令营",
    role: "call",
    fields: {
      apply: {
        value: { end: { date: deadline } },
        evidence: [{ quote: "正文" }],
        confidence: 0.9,
      },
    },
  };
  await extract(called.snapshot_id, [program]);
  await extract(unplaced.snapshot_id, [{ ...program, college_id: 999999 }]);
  await extract(about.snapshot_id, []);

  const ids = snapshots.map((s) => s.snapshot_id);
  const kept = await db
    .selectFrom("attachments")
    .select("snapshot_id")
    .where("snapshot_id", "in", ids)
    .where("data", "is not", null)
    .execute();
  expect(new Set(kept.map((a) => a.snapshot_id))).toEqual(new Set(ids.slice(0, 2)));
  // One is kept for its version alone, the other for its review item alone.
  const reviewed = await db
    .selectFrom("review_items")
    .select("snapshot_id")
    .where("snapshot_id", "in", ids)
    .execute();
  expect(reviewed.map((r) => r.snapshot_id)).toEqual([unplaced.snapshot_id]);
  expect(await stored(about.snapshot_id)).toMatchObject([
    { text: "简章" },
    { failure: "unreadable" },
  ]);
  // Extracted again finding nothing, a snapshot keeps the files its versions stand on.
  await db
    .updateTable("snapshots")
    .set({ queued_at: new Date() })
    .where("id", "=", called.snapshot_id)
    .execute();
  await extract(called.snapshot_id, []);
  const [file] = await stored(called.snapshot_id);
  expect(file.data).not.toBeNull();
  // Fetched again unchanged, the notice about none isn't asked for its files, the others are for
  // the one still missing.
  expect((await post(news)).missing_files).toEqual([]);
  expect((await post(camp)).missing_files).toEqual([1]);
  expect((await post(held)).missing_files).toEqual([1]);
});

test("a round's attachments not read are kept with it, none when it lists none", async () => {
  const source = await newSource("c3.edu.cn");
  const now = Math.floor(Date.now() / 1000);
  const run = {
    source_id: source.id,
    finished_at: now,
    listed: 1,
    notice_failures: [],
    usage: [],
  };
  const failure = {
    notice_url: "https://c3.edu.cn/1.htm",
    url: "https://c3.edu.cn/j.pdf",
    failure: "too_large" as const,
  };
  const reported = [
    { ...run, started_at: now - 120, attachment_failures: [failure], attachment_failure_count: 1 },
    { ...run, started_at: now - 60 },
    // Thousands, of which the first are listed.
    {
      ...run,
      started_at: now,
      attachment_failures: Array.from({ length: 100 }, () => failure),
      attachment_failure_count: 27_500,
    },
  ];
  for (const json of reported) expect((await api.runs.$post({ json }, crawler)).status).toBe(204);
  // A count short of the ones listed would hide them on the dashboard.
  for (const attachment_failure_count of [undefined, 0]) {
    const json = {
      ...run,
      started_at: now + 60,
      attachment_failures: [failure],
      attachment_failure_count,
    };
    expect((await api.runs.$post({ json }, crawler)).status).toBe(400);
  }
  const rows = await db
    .selectFrom("crawl_runs")
    .select(["attachment_failures", "attachment_failure_count"])
    .where("source_id", "=", source.id)
    .orderBy("started_at")
    .execute();
  expect(rows.map((row) => [row.attachment_failures, row.attachment_failure_count])).toEqual([
    [[failure], 1],
    [[], 0],
    [Array.from({ length: 100 }, () => failure), 27_500],
  ]);
});

test("a notice of a program still open comes back to be fetched once a day", async () => {
  const source = await newSource("d.edu.cn");
  const items = [{ url: "https://d.edu.cn/1.htm", title: "冬令营通知" }];
  const [notice] = (await list(source.id, items)).pending;
  await api.sources[":id"].screening.$post(
    {
      param: { id: String(source.id) },
      json: { results: [{ notice_id: notice.id, score: 0.9, screened_in: true }], usage: [] },
    },
    crawler,
  );
  const { snapshot_id } = await snapshot(notice.id);
  const collegeId = await collegeOf(source.id);
  const deadline = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);
  await extract(snapshot_id, [
    {
      college_id: collegeId,
      cohort: Number(deadline.slice(0, 4)) + 1,
      kind: "winter_camp",
      name: "冬令营",
      role: "call",
      fields: {
        apply: {
          value: { end: { date: deadline } },
          evidence: [{ quote: "正文" }],
          confidence: 0.9,
        },
      },
    },
  ]);
  expect((await list(source.id, items)).pending).toEqual([]);

  const dayAgo = new Date(Date.now() - 25 * 3600_000);
  await db.updateTable("notices").set({ checked_at: dayAgo }).where("id", "=", notice.id).execute();
  expect((await list(source.id, items)).pending).toMatchObject([{ id: notice.id, step: "fetch" }]);

  // Once the program has closed, nothing more to watch for.
  await db
    .updateTable("programs")
    .set({ apply_deadline: dayAgo })
    .where("college_id", "=", collegeId)
    .execute();
  expect((await list(source.id, items)).pending).toEqual([]);
});

test("a source is due again from 18:00 Beijing time the next day", async () => {
  const source = await newSource("daily.edu.cn");
  const token = await db
    .selectFrom("crawler_tokens")
    .select("id")
    .where("name", "=", "test")
    .executeTakeFirstOrThrow();
  // Crawled at 18:30 Beijing time.
  await db
    .updateTable("sources")
    .set({ crawled_at: new Date("2026-11-15T10:30:00Z") })
    .where("id", "=", source.id)
    .execute();
  const handedOut = async (now: string) =>
    (await takeWork(token.id, new Date(now))).sources.some((s) => s.id === source.id);
  expect(await handedOut("2026-11-16T09:59:59Z")).toBe(false);
  expect(await handedOut("2026-11-16T10:00:00Z")).toBe(true);
});
