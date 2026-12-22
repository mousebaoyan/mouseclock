import { testClient } from "hono/testing";
import { sql } from "kysely";
import { beforeAll, expect, test } from "vitest";
import { fakeUsers, type FakeUser } from "../../../test/fake-mousehole.ts";
import { startExtraction } from "../../../test/programs.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import { env } from "../../platform/env.ts";
import { login } from "../accounts/service.ts";
import type { Current } from "../programs/project.ts";
import { rebuild } from "../programs/record.ts";
import type { ExtractedFields, Kind, StoredValue } from "../programs/schemas.ts";
import { createCrawlerToken } from "./tokens.ts";
import type { UnresolvedDate } from "./schemas.ts";

const v1 = testClient(app).api.v1;
const api = v1.crawler;

let crawler = { headers: {} };
let member = { headers: { cookie: "", origin: env.PUBLIC_URL } };
let editor = member;
let admin = member;

async function session(profile: FakeUser) {
  const token = await login(profile, "fake", { ip: null, userAgent: "test" });
  return { headers: { cookie: `mouseclock_session=${token}`, origin: env.PUBLIC_URL } };
}

beforeAll(async () => {
  crawler = { headers: { authorization: `Bearer ${await createCrawlerToken("test")}` } };
  [member, editor, admin] = await Promise.all(fakeUsers.slice(0, 3).map(session));
});

const BODY = [
  "报名时间：2026年6月1日8:00至6月14日17:00，逾期不予受理。",
  "活动于7月6日至9日在本院举行。",
  "材料请于6月20日前寄出。",
].join("\n");

// A school with two colleges and a source on the first, and a notice published on 2026-05-19
// with its first snapshot; returns what an extraction refers to.
async function setUp(host: string) {
  const school = await db
    .insertInto("schools")
    .values({ name: host })
    .returning("id")
    .executeTakeFirstOrThrow();
  const [cs, se] = await db
    .insertInto("colleges")
    .values([
      { school_id: school.id, name: "计算机学院", kind: "college", region: "四川" },
      { school_id: school.id, name: "软件学院", kind: "college", region: "四川" },
    ])
    .returning("id")
    .execute();
  const source = await db
    .insertInto("sources")
    .values({ college_id: cs.id, url: `https://${host}/tzgg.htm` })
    .returning("id")
    .executeTakeFirstOrThrow();
  const notice = await db
    .insertInto("notices")
    .values({
      source_id: source.id,
      url: `https://${host}/1.htm`,
      title: "夏令营通知",
      published_on: "2026-05-19",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const { snapshot_id } = await snapshot(notice.id, BODY);
  return { cs: cs.id, se: se.id, notice: notice.id, snapshot: snapshot_id };
}

async function snapshot(noticeId: number, text: string) {
  const res = await api.notices[":id"].snapshot.$post(
    {
      param: { id: String(noticeId) },
      json: {
        fetched_at: 1780000000,
        html: "",
        text,
        usage: [],
        attachments: [
          {
            name: "申请表.docx",
            url: "https://x.edu.cn/f.docx",
            content_type: "x",
            text: "附件一 申请表",
            read_from_pictures: false,
          },
          {
            name: "海报.png",
            url: "https://x.edu.cn/p.png",
            content_type: "image/png",
            text: "拟招收100人\n咨询邮箱：cs@x.edu.cn",
            read_from_pictures: true,
          },
        ],
      },
    },
    crawler,
  );
  if (res.status !== 200) throw new Error(`status ${res.status}`);
  return res.json();
}

async function extract(
  snapshotId: number,
  programs: {
    program_id?: number;
    college_id: number;
    cohort?: number;
    kind?: Kind;
    name?: string;
    role?: "call" | "update" | "result";
    fields: ExtractedFields;
    unresolved_dates?: UnresolvedDate[];
    checked?: ("no_deadline" | "new")[];
  }[],
) {
  const id = await startExtraction(snapshotId);
  const res = await api.extractions[":id"].$put(
    {
      param: { id: String(id) },
      json: {
        programs: programs.map((p) => ({
          cohort: 2027,
          kind: "summer_camp" as const,
          name: "2026 年夏令营",
          role: "call" as const,
          ...p,
        })),
        usage: [{ model: "llm", input_tokens: 3000, output_tokens: 400 }],
      },
    },
    crawler,
  );
  expect(res.status).toBe(204);
}

const sure = (quote: string, attachment?: number) => ({
  evidence: [attachment === undefined ? { quote } : { quote, attachment }],
  confidence: 0.95,
});

const doubtful = <T>(value: T, quote: string) => ({
  value,
  evidence: [{ quote }],
  confidence: 0.3,
});

const APPLY = {
  value: {
    start: { date: "2026-06-01", time: "08:00" },
    end: { date: "2026-06-14", time: "17:00" },
  },
  ...sure("报名时间：2026年6月1日8:00至6月14日17:00"),
};

test("unparsed update dates wait for review without overwriting existing dates or duplicating items", async () => {
  const { cs, notice, snapshot: first } = await setUp("raw-date.edu.cn");
  await extract(first, [{ college_id: cs, fields: { apply: APPLY } }]);
  const [program] = await programsOf(cs);
  const raw = "截止顺延至下周二17点。名额120人。";
  const second = await snapshot(notice, raw);
  const payload = [
    {
      program_id: program.id,
      college_id: cs,
      role: "update" as const,
      fields: { quota: { value: "120人", ...sure("名额120人") } },
      unresolved_dates: [
        {
          field: "apply.end" as const,
          text: "下周二17点",
          evidence: sure("截止顺延至下周二17点").evidence,
        },
      ],
    },
  ];
  await extract(second.snapshot_id, payload);
  await extract(second.snapshot_id, payload);
  const current = await fieldsOf(program.id);
  expect(current["apply:start"]).toEqual(APPLY.value.start);
  expect(current["apply:end"]).toEqual(APPLY.value.end);
  expect(current.quota).toBe("120人");
  expect(await reviewOf(second.snapshot_id)).toEqual([
    { reason: "unparsed_date", key: null, program_id: program.id },
  ]);
  const listed = await v1["review-items"].$get({ query: { reason: "unparsed_date" } }, editor);
  expect(listed.status).toBe(200);
  if (listed.status !== 200) throw new Error("Cannot list raw date review");
  const { items } = await listed.json();
  const item = items.find((i) => i.notice.snapshot_id === second.snapshot_id);
  expect(item?.extracted?.program.unresolved_dates).toEqual(payload[0].unresolved_dates);
  if (!item) throw new Error("Missing raw date review");
  const accepted = await v1["review-items"][":id"].accept.$post(
    { param: { id: String(item.id) }, json: {} },
    editor,
  );
  expect(accepted.status).toBe(204);
  expect((await fieldsOf(program.id))["apply:end"]).toEqual(APPLY.value.end);
});

test("merging a duplicate preserves its pending unparsed dates on the original project", async () => {
  const { cs, notice, snapshot: first } = await setUp("duplicate-raw.edu.cn");
  await extract(first, [{ college_id: cs, fields: { apply: APPLY } }]);
  const [original] = await programsOf(cs);
  const text = "报名截止改为下周二17点。";
  const second = await noticeOn(notice, "2026-05-19", text);
  await extract(second, [
    {
      college_id: cs,
      fields: {},
      unresolved_dates: [
        {
          field: "apply.end",
          text: "下周二17点",
          evidence: [{ quote: text }],
        },
      ],
    },
  ]);
  const items = await pendingOf(second);
  const duplicate = items.find((item) => item.reason === "possible_duplicate");
  const unresolved = items.find((item) => item.reason === "unparsed_date");
  if (!duplicate || !unresolved) throw new Error("Missing duplicate or raw date review");
  const res = await v1["review-items"][":id"].accept.$post(
    { param: { id: String(duplicate.id) }, json: { program_id: original.id } },
    editor,
  );
  expect(res.status).toBe(204);
  const remaining = await pendingOf(second);
  expect(remaining).toHaveLength(1);
  expect(remaining[0]).toMatchObject({
    id: unresolved.id,
    reason: "unparsed_date",
    program_id: original.id,
  });
});

test("unparsed dates require original evidence and cannot also contain a guessed normalized value", async () => {
  const { cs, snapshot: snap } = await setUp("bad-raw-date.edu.cn");
  for (const value of [
    { text: "不存在的日期", fields: {} },
    { text: "6月14日17:00", fields: { apply: APPLY } },
  ]) {
    const res = await api.extractions[":id"].$put(
      {
        param: { id: String(await startExtraction(snap)) },
        json: {
          programs: [
            {
              college_id: cs,
              cohort: 2027,
              kind: "summer_camp",
              role: "call",
              name: "夏令营",
              fields: value.fields,
              unresolved_dates: [
                { field: "apply.end", text: value.text, evidence: APPLY.evidence },
              ],
            },
          ],
          usage: [],
        },
      },
      crawler,
    );
    expect(res.status).toBe(400);
  }
  expect(await programsOf(cs)).toEqual([]);
});

test("a new call with an unparsed deadline creates one specific review, not a missing-deadline duplicate", async () => {
  const { cs, notice } = await setUp("new-raw-date.edu.cn");
  const { snapshot_id } = await snapshot(notice, "报名截止为下周二17点。");
  await extract(snapshot_id, [
    {
      college_id: cs,
      fields: {},
      unresolved_dates: [
        {
          field: "apply.end",
          text: "下周二17点",
          evidence: sure("报名截止为下周二17点").evidence,
        },
      ],
    },
  ]);
  const [program] = await programsOf(cs);
  expect(program.apply_deadline).toBeNull();
  expect(await reviewOf(snapshot_id)).toEqual([
    { reason: "unparsed_date", key: null, program_id: program.id },
  ]);
});

async function programsOf(collegeId: number) {
  return db
    .selectFrom("programs")
    .select(["id", "cohort", "kind", "name", "apply_start", "apply_deadline"])
    .where("college_id", "=", collegeId)
    .orderBy("id")
    .execute();
}

async function fieldsOf(programId: number) {
  const { fields } = await db
    .selectFrom("programs")
    .select(sql<Record<string, Current>>`fields`.as("fields"))
    .where("id", "=", programId)
    .executeTakeFirstOrThrow();
  return Object.fromEntries(Object.entries(fields).map(([key, { value }]) => [key, value]));
}

function correct(id: number, changes: { field: string; value: StoredValue }[], as = editor) {
  return v1["review-items"][":id"].correct.$post(
    { param: { id: String(id) }, json: { changes } },
    as,
  );
}

async function reviewOf(snapshotId: number) {
  return db
    .selectFrom("review_items")
    .select(["reason", "key", "program_id"])
    .where("snapshot_id", "=", snapshotId)
    .orderBy("id")
    .execute();
}

test("a call makes a program with its fields once, however often it is extracted", async () => {
  const { cs, snapshot: snap } = await setUp("a.edu.cn");
  const fields: ExtractedFields = {
    apply: APPLY,
    // Lines broken differently from the text, and a quote from the attachment.
    event: {
      value: { start: { date: "2026-07-06" }, end: { date: "2026-07-09" } },
      ...sure("活动于7月6日\n至9日在本院举行"),
    },
    materials: { value: ["申请表"], ...sure("附件一 申请表", 0) },
  };
  await extract(snap, [{ college_id: cs, fields }]);
  await extract(snap, [{ college_id: cs, fields }]);

  const [program, ...others] = await programsOf(cs);
  expect(others).toEqual([]);
  expect(program).toMatchObject({ cohort: 2027, kind: "summer_camp", name: "2026 年夏令营" });
  expect(program.apply_deadline?.toISOString()).toBe("2026-06-14T09:00:00.000Z");
  expect(await fieldsOf(program.id)).toEqual({
    "apply:start": { date: "2026-06-01", time: "08:00" },
    "apply:end": { date: "2026-06-14", time: "17:00" },
    "event:start": { date: "2026-07-06" },
    "event:end": { date: "2026-07-09" },
    materials: ["申请表"],
  });
  const versions = await db
    .selectFrom("program_versions")
    .select(["number", "role", "changes"])
    .where("program_id", "=", program.id)
    .execute();
  expect(versions).toEqual([
    {
      number: 1,
      role: "call",
      changes: ["apply:start", "apply:end", "event:start", "event:end", "materials"],
    },
  ]);
  expect(await reviewOf(snap)).toEqual([]);
});

test("fields without their quotes, unsure ones and deadlines before the notice wait for review", async () => {
  const { cs, snapshot: snap } = await setUp("b.edu.cn");
  await extract(snap, [
    {
      college_id: cs,
      fields: {
        apply: { ...APPLY, value: { end: { date: "2026-05-01" } } },
        quota: { value: "100 人", ...sure("拟招收100人") },
        contacts: { value: ["张老师"], evidence: APPLY.evidence, confidence: 0.3 },
        apply_url: { value: "https://b.edu.cn/apply", ...sure("报名时间") },
        degrees: { value: ["direct_phd", "master"], ...sure("报名时间") },
        // A guess is left out, not asked about, though its quote isn't there either.
        majors: doubtful(["软件工程"], "招收软件工程专业"),
      },
    },
  ]);
  const [program] = await programsOf(cs);
  expect(await fieldsOf(program.id)).toEqual({
    apply_url: "https://b.edu.cn/apply",
    degrees: ["master", "direct_phd"],
  });
  expect(await reviewOf(snap)).toEqual([
    { reason: "implausible", key: "apply:end", program_id: program.id },
    { reason: "evidence_not_found", key: "quota", program_id: program.id },
    { reason: "low_confidence", key: "contacts", program_id: program.id },
  ]);
});

test("a window starting after it ends waits for review, an end given alone against the other", async () => {
  const { cs, notice, snapshot: first } = await setUp("reversed.edu.cn");
  const event = {
    value: { start: { date: "2026-07-09" }, end: { date: "2026-07-06" } },
    ...sure("活动于7月6日至9日在本院举行。"),
  };
  const dates = {
    value: [
      {
        label: "寄材料",
        start: { date: "2026-06-20", mark: "before" as const },
        end: { date: "2026-06-19" },
      },
      // The same minute at both ends is a moment.
      {
        label: "面试",
        start: { date: "2026-07-06", time: "09:00" },
        end: { date: "2026-07-06", time: "09:00" },
      },
    ],
    ...sure("材料请于6月20日前寄出。"),
  };
  await extract(first, [{ college_id: cs, fields: { apply: APPLY, event, dates } }]);
  const [program] = await programsOf(cs);
  expect(Object.keys(await fieldsOf(program.id)).sort()).toEqual([
    "apply:end",
    "apply:start",
    "dates:面试",
  ]);
  expect(await reviewOf(first)).toEqual([
    { reason: "implausible", key: "event:start", program_id: program.id },
    { reason: "implausible", key: "event:end", program_id: program.id },
    { reason: "implausible", key: "dates:寄材料", program_id: program.id },
  ]);

  // A deadline moved to before applications open, as they stand.
  const { snapshot_id: second } = await snapshot(notice, "报名截止改为5月30日。");
  const end = { value: { end: { date: "2026-05-30" } }, ...sure("报名截止改为5月30日。") };
  await extract(second, [
    { program_id: program.id, college_id: cs, role: "update", fields: { apply: end } },
  ]);
  expect(await reviewOf(second)).toEqual([
    { reason: "implausible", key: "apply:end", program_id: program.id },
  ]);
  // Nor does a reviewer's yes put it on the table.
  const [held] = await pendingOf(second);
  const res = await accept(held.id);
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({
    error: { code: "reversed_window", message: "报名时间的开始晚于结束" },
  });
});

test("a window is checked with the end a person set, which the version doesn't change", async () => {
  const { cs, notice, snapshot: first } = await setUp("reversed-edit.edu.cn");
  await extract(first, [{ college_id: cs, fields: { apply: APPLY } }]);
  const [program] = await programsOf(cs);
  const edited = await v1.programs[":id"].$patch(
    {
      param: { id: String(program.id) },
      json: {
        changes: [{ field: "apply:start", value: { date: "2026-06-10" } }],
        reason: "原文写的",
        basis: "https://reversed-edit.edu.cn/1.htm",
      },
    },
    editor,
  );
  expect(edited.status).toBe(200);
  const { snapshot_id: second } = await snapshot(notice, "报名时间：6月5日至6月8日。");
  const apply = {
    value: { start: { date: "2026-06-05" }, end: { date: "2026-06-08" } },
    ...sure("报名时间：6月5日至6月8日。"),
  };
  await extract(second, [
    { program_id: program.id, college_id: cs, role: "update", fields: { apply } },
  ]);
  expect(await reviewOf(second)).toEqual([
    { reason: "conflicts_edit", key: "apply:start", program_id: program.id },
    { reason: "implausible", key: "apply:end", program_id: program.id },
  ]);
  expect(await fieldsOf(program.id)).toMatchObject({ "apply:end": APPLY.value.end });
});

test("fields quoted from a picture wait for review, as the LLM may have misread it", async () => {
  const { cs, snapshot: snap } = await setUp("p.edu.cn");
  await extract(snap, [
    {
      college_id: cs,
      fields: {
        apply: APPLY,
        quota: { value: "100 人", ...sure("拟招收100人", 1) },
        contacts: { value: ["cs@x.edu.cn"], ...sure("咨询邮箱：cs@x.edu.cn", 1) },
        materials: { value: ["申请表"], ...sure("附件一 申请表", 0) },
      },
    },
  ]);
  const [program] = await programsOf(cs);
  expect(Object.keys(await fieldsOf(program.id)).sort()).toEqual([
    "apply:end",
    "apply:start",
    "materials",
  ]);
  expect(await reviewOf(snap)).toEqual([
    { reason: "evidence_in_picture", key: "quota", program_id: program.id },
    { reason: "evidence_in_picture", key: "contacts", program_id: program.id },
  ]);
});

test("fields a second model bore out go on the table, whether quoted from a picture or unsure", async () => {
  const { cs, snapshot: snap } = await setUp("p2.edu.cn");
  await extract(snap, [
    {
      college_id: cs,
      fields: {
        quota: { value: "100 人", ...sure("拟招收100人", 1), checked: true },
        majors: { value: ["软件工程"], evidence: APPLY.evidence, confidence: 0.3, checked: true },
        // Bearing a value out answers neither a quote that isn't in the notice nor a deadline
        // before it.
        contacts: { value: ["cs@y.edu.cn"], ...sure("咨询邮箱：cs@y.edu.cn", 1), checked: true },
        apply: { ...APPLY, value: { end: { date: "2026-05-01" } }, checked: true },
      },
    },
  ]);
  const [program] = await programsOf(cs);
  expect(Object.keys(await fieldsOf(program.id)).sort()).toEqual(["majors", "quota"]);
  expect(await reviewOf(snap)).toEqual([
    { reason: "implausible", key: "apply:end", program_id: program.id },
    { reason: "evidence_not_found", key: "contacts", program_id: program.id },
  ]);
});

test("a call taking applications until it is full isn't asked for a deadline", async () => {
  const { cs, snapshot: snap } = await setUp("rolling.edu.cn");
  const apply = { ...APPLY, value: { start: APPLY.value.start, rolling: true as const } };
  await extract(snap, [{ college_id: cs, fields: { apply } }]);
  expect(await reviewOf(snap)).toEqual([]);
});

test("a second model's word that a call has no deadline, or that a program is new, is taken", async () => {
  const { cs, notice, snapshot: snap } = await setUp("g2.edu.cn");
  await extract(snap, [{ college_id: cs, fields: {}, checked: ["no_deadline"] }]);
  const second = await noticeOn(notice, "2026-05-19", `${BODY}\n第二批`);
  await extract(second, [{ college_id: cs, fields: { apply: APPLY }, checked: ["new"] }]);
  expect(await programsOf(cs)).toHaveLength(2);
  expect([...(await reviewOf(snap)), ...(await reviewOf(second))]).toEqual([]);
});

test("a call is asked for its deadline when an attachment wasn't read, which the review says", async () => {
  const { cs, notice } = await setUp("g3.edu.cn");
  const res = await api.notices[":id"].snapshot.$post(
    {
      param: { id: String(notice) },
      json: {
        fetched_at: 1780000000,
        html: "",
        text: `${BODY}\n报名办法见附件`,
        usage: [],
        attachments: [
          {
            name: "招生简章.pdf",
            url: "https://x.edu.cn/j.pdf",
            content_type: "application/pdf",
            failure: "download_failed",
            detail: "HTTP 403",
          },
        ],
      },
    },
    crawler,
  );
  if (res.status !== 200) throw new Error(`status ${res.status}`);
  const { snapshot_id: snap } = await res.json();
  // The second model didn't see the attachment either.
  await extract(snap, [{ college_id: cs, fields: {}, checked: ["no_deadline"] }]);
  const [program] = await programsOf(cs);
  expect(await reviewOf(snap)).toEqual([
    { reason: "no_deadline", key: null, program_id: program.id },
  ]);
  const listed = await v1["review-items"].$get({ query: { reason: "no_deadline" } }, editor);
  expect(listed.status).toBe(200);
  if (listed.status !== 200) return;
  expect((await listed.json()).items).toMatchObject([
    {
      notice: {
        snapshot_id: snap,
        attachments: [{ name: "招生简章.pdf", failure: "download_failed", detail: "HTTP 403" }],
      },
    },
  ]);
});

test("a later notice changes the parts it states, adds dates by label, and keeps a person's edits", async () => {
  const { cs, notice, snapshot: first } = await setUp("c.edu.cn");
  await extract(first, [
    {
      college_id: cs,
      fields: {
        apply: APPLY,
        dates: {
          value: [{ label: "材料寄出", end: { date: "2026-06-20", mark: "before" } }],
          ...sure("材料请于6月20日前寄出"),
        },
        quota: { value: "100 人", ...sure("逾期不予受理") },
      },
    },
  ]);
  const [{ id: programId }] = await programsOf(cs);
  const user = await db
    .insertInto("users")
    .values({
      // Not one of the fake users the review tests log in as.
      mousehole_id: 100,
      display_name: "鼠鼠",
      level: 3,
      role: "user",
      frozen: false,
      muted: false,
      mousehole_token: "t",
      synced_at: new Date(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("edits")
    .values({
      program_id: programId,
      field: "quota",
      new_value: JSON.stringify("120 人"),
      reason: "原文写的是 120 人",
      basis: "https://c.edu.cn/1.htm",
      user_id: user.id,
      via: "web",
    })
    .execute();
  await db.transaction().execute((trx) => rebuild(trx, programId));

  const extended = `${BODY}\n报名截止延长至6月21日。确认参加请于7月1日前回复。名额150人。`;
  const second = await snapshot(notice, extended);
  await extract(second.snapshot_id, [
    {
      program_id: programId,
      college_id: cs,
      role: "update",
      fields: {
        apply: { value: { end: { date: "2026-06-21" } }, ...sure("报名截止延长至6月21日") },
        dates: {
          value: [{ label: "确认参加", end: { date: "2026-07-01", mark: "before" } }],
          ...sure("确认参加请于7月1日前回复"),
        },
        quota: { value: "150 人", ...sure("名额150人") },
      },
    },
  ]);

  expect(await fieldsOf(programId)).toEqual({
    "apply:start": { date: "2026-06-01", time: "08:00" },
    "apply:end": { date: "2026-06-21" },
    "dates:材料寄出": { end: { date: "2026-06-20", mark: "before" } },
    "dates:确认参加": { end: { date: "2026-07-01", mark: "before" } },
    quota: "120 人",
  });
  const [, version] = await db
    .selectFrom("program_versions")
    .select(["number", "changes"])
    .where("program_id", "=", programId)
    .orderBy("number")
    .execute();
  expect(version).toEqual({ number: 2, changes: ["apply:end", "dates:确认参加"] });
  const [program] = await programsOf(cs);
  expect(program.apply_start?.toISOString()).toBe("2026-06-01T00:00:00.000Z");
  expect(program.apply_deadline?.toISOString()).toBe("2026-06-21T16:00:00.000Z");
  expect(await reviewOf(second.snapshot_id)).toEqual([
    { reason: "conflicts_edit", key: "quota", program_id: programId },
  ]);
});

// Another notice of the source, published on the day, with its first snapshot.
// Another notice of the same source; a duplicate comes from one, as a notice that changed is still
// about the programs it was (design §8.4).
let notices = 0;
async function noticeOn(sameSource: number, publishedOn: string, text: string) {
  const { source_id } = await db
    .selectFrom("notices")
    .select("source_id")
    .where("id", "=", sameSource)
    .executeTakeFirstOrThrow();
  const notice = await db
    .insertInto("notices")
    .values({
      source_id,
      url: `https://x.edu.cn/${++notices}.htm`,
      title: "通知",
      published_on: publishedOn,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return (await snapshot(notice.id, text)).snapshot_id;
}

test("notices count by when they came out, and a list only adds what the program lacks", async () => {
  const { cs, notice, snapshot: first } = await setUp("order.edu.cn");
  await extract(first, [{ college_id: cs, fields: { apply: APPLY } }]);
  const [{ id: programId }] = await programsOf(cs);
  // Read after the one of 2026-05-19, but out before it.
  const earlier = await noticeOn(notice, "2026-05-10", "报名截止6月10日。名额80人。");
  await extract(earlier, [
    {
      program_id: programId,
      college_id: cs,
      fields: {
        apply: { value: { end: { date: "2026-06-10" } }, ...sure("报名截止6月10日") },
        quota: { value: "80人", ...sure("名额80人") },
      },
    },
  ]);
  // Stated again by a later notice, the value is from that one: an older notice read after it
  // doesn't change it.
  const again = await noticeOn(notice, "2026-06-01", "名额80人。");
  const older = await noticeOn(notice, "2026-05-15", "名额60人。");
  for (const [snap, quota] of [
    [again, "80人"],
    [older, "60人"],
  ] as const) {
    await extract(snap, [
      {
        program_id: programId,
        college_id: cs,
        role: "update",
        fields: { quota: { value: quota, ...sure(`名额${quota}`) } },
      },
    ]);
  }
  // The same day as the deadline there is, without its time.
  const vaguer = await noticeOn(notice, "2026-05-25", "报名截止6月14日。");
  await extract(vaguer, [
    {
      program_id: programId,
      college_id: cs,
      role: "update",
      fields: { apply: { value: { end: { date: "2026-06-14" } }, ...sure("报名截止6月14日") } },
    },
  ]);
  const list = await noticeOn(
    notice,
    "2026-06-20",
    "入营名单。报名自即日起。请于7月1日12:00前确认参加。活动于7月6日至9日举行。名额50人。确认网址https://x.edu.cn/confirm",
  );
  await extract(list, [
    {
      program_id: programId,
      college_id: cs,
      role: "result",
      fields: {
        apply: {
          value: { end: { date: "2026-07-01", time: "12:00" } },
          ...sure("请于7月1日12:00前确认参加"),
        },
        event: {
          value: { start: { date: "2026-07-06" }, end: { date: "2026-07-09" } },
          ...sure("活动于7月6日至9日举行"),
        },
        quota: { value: "50人", ...sure("名额50人") },
        apply_url: {
          value: "https://x.edu.cn/confirm",
          ...sure("确认网址https://x.edu.cn/confirm"),
        },
      },
      unresolved_dates: [
        { field: "apply.start", text: "即日起", evidence: sure("报名自即日起").evidence },
      ],
    },
  ]);

  expect(await fieldsOf(programId)).toEqual({
    "apply:start": APPLY.value.start,
    "apply:end": APPLY.value.end,
    "event:start": { date: "2026-07-06" },
    "event:end": { date: "2026-07-09" },
    quota: "80人",
  });
  for (const snap of [earlier, again, older, vaguer, list]) {
    expect(await reviewOf(snap)).toEqual([]);
  }
});

test("a program made before its call takes the call's name, unless a person has named it", async () => {
  const { cs, se, notice, snapshot: list } = await setUp("named.edu.cn");
  await extract(list, [
    { college_id: cs, role: "result", name: "计算机学院入营名单", fields: {} },
    { college_id: se, role: "result", name: "软件学院入营名单", fields: {} },
  ]);
  const [listed] = await programsOf(cs);
  const [named] = await programsOf(se);
  const edit = await v1.programs[":id"].$patch(
    {
      param: { id: String(named.id) },
      json: {
        changes: [{ field: "name", value: "软件学院夏令营" }],
        reason: "名单的标题",
        basis: "https://named.edu.cn/1.htm",
      },
    },
    editor,
  );
  expect(edit.status).toBe(200);
  const update = await noticeOn(notice, "2026-05-20", "夏令营时间调整。");
  await extract(update, [
    { program_id: listed.id, college_id: cs, role: "update", name: "夏令营时间调整", fields: {} },
  ]);
  const call = await noticeOn(notice, "2026-05-01", "夏令营报名通知。");
  await extract(call, [
    { program_id: listed.id, college_id: cs, fields: {} },
    { program_id: named.id, college_id: se, fields: {} },
  ]);
  // Once it has a call, another doesn't rename it.
  const another = await noticeOn(notice, "2026-05-02", "夏令营补充通知。");
  await extract(another, [
    { program_id: listed.id, college_id: cs, name: "夏令营补充通知", fields: {} },
  ]);

  expect((await programsOf(cs)).map((p) => p.name)).toEqual(["2026 年夏令营"]);
  expect((await programsOf(se)).map((p) => p.name)).toEqual(["软件学院夏令营"]);
});

test("programs that can't be placed wait for review, and an irrelevant notice is just done", async () => {
  const elsewhere = await setUp("d.edu.cn");
  await extract(elsewhere.snapshot, [{ college_id: elsewhere.cs, fields: { apply: APPLY } }]);
  const [foreign] = await programsOf(elsewhere.cs);

  const { cs, se, notice, snapshot: snap } = await setUp("e.edu.cn");
  await extract(snap, [
    { college_id: se, fields: { apply: APPLY } },
    { college_id: elsewhere.cs, fields: {} },
    { college_id: cs, cohort: 2030, fields: {} },
    { college_id: cs, program_id: foreign.id, fields: {} },
  ]);
  expect(await programsOf(se)).toHaveLength(1);
  expect(await programsOf(cs)).toEqual([]);
  expect(await reviewOf(snap)).toEqual([
    { reason: "unknown_college", key: null, program_id: null },
    { reason: "implausible_cohort", key: null, program_id: null },
    { reason: "unknown_program", key: null, program_id: null },
  ]);

  const { snapshot_id: irrelevant } = await snapshot(notice, "运动会通知");
  await extract(irrelevant, []);
  const done = await db
    .selectFrom("snapshots")
    .select("queued_at")
    .where("id", "=", irrelevant)
    .executeTakeFirstOrThrow();
  expect(done.queued_at).toBeNull();
});

test("a new program like one already there is flagged as a possible duplicate", async () => {
  const { cs, notice, snapshot: snap } = await setUp("g.edu.cn");
  await extract(snap, [{ college_id: cs, fields: { apply: APPLY } }]);
  const second = await noticeOn(notice, "2026-05-19", `${BODY}\n第二批`);
  await extract(second, [{ college_id: cs, fields: { apply: APPLY } }]);
  const [, batch2] = await programsOf(cs);
  expect(await reviewOf(second)).toEqual([
    { reason: "possible_duplicate", key: null, program_id: batch2.id },
  ]);
});

test("a notice that changed stays with the programs it was about, whatever the models say", async () => {
  const { cs, notice, snapshot: first } = await setUp("resumed.edu.cn");
  await extract(first, [{ college_id: cs, fields: { apply: APPLY } }]);
  const [program] = await programsOf(cs);
  // Taken for another kind this time, and new to both models.
  const { snapshot_id: second } = await snapshot(notice, `${BODY}\n附件已更新`);
  await extract(second, [
    { college_id: cs, kind: "pre_recommendation", fields: { apply: APPLY }, checked: ["new"] },
  ]);
  expect(await programsOf(cs)).toEqual([program]);
  expect(await reviewOf(second)).toEqual([]);
  // Put off, and still not known.
  const { snapshot_id: third } = await snapshot(notice, `${BODY}\n报名截止延长至6月21日17:00。`);
  await extract(third, [
    {
      college_id: cs,
      fields: {
        apply: {
          value: { ...APPLY.value, end: { date: "2026-06-21", time: "17:00" } },
          ...sure("报名截止延长至6月21日17:00"),
        },
      },
      checked: ["new"],
    },
  ]);
  expect(await programsOf(cs)).toEqual([
    { ...program, apply_deadline: new Date("2026-06-21T17:00+08:00") },
  ]);
  // A second batch beside the first, which extraction recognised: the second is new.
  const { snapshot_id: fourth } = await snapshot(notice, `${BODY}\n第二批`);
  await extract(fourth, [
    { program_id: program.id, college_id: cs, fields: { apply: APPLY } },
    { college_id: cs, name: "第二批", fields: { apply: APPLY } },
  ]);
  const [, batch2] = await programsOf(cs);
  expect(await reviewOf(fourth)).toEqual([
    { reason: "possible_duplicate", key: null, program_id: batch2.id },
  ]);
  const versions = await db
    .selectFrom("program_versions")
    .select("snapshot_id")
    .where("program_id", "=", program.id)
    .orderBy("number")
    .execute();
  expect(versions.map((v) => v.snapshot_id)).toEqual([first, second, third, fourth]);
});

test("a changed notice's program with no number is new where it can't be told which it was", async () => {
  // Two with no number, of the college of one the notice was about.
  const two = await setUp("resumed2.edu.cn");
  await extract(two.snapshot, [{ college_id: two.cs, fields: { apply: APPLY } }]);
  const { snapshot_id: asked } = await snapshot(two.notice, `${BODY}\n第二批`);
  await extract(asked, [
    { college_id: two.cs, fields: { apply: APPLY } },
    { college_id: two.cs, name: "第二批", fields: { apply: APPLY } },
  ]);
  expect(await programsOf(two.cs)).toHaveLength(3);
  // One with no number, of the college of two the notice was about.
  const one = await setUp("resumed3.edu.cn");
  await extract(one.snapshot, [
    { college_id: one.cs, fields: { apply: APPLY } },
    { college_id: one.cs, kind: "pre_recommendation", name: "预推免", fields: { apply: APPLY } },
  ]);
  const { snapshot_id: told } = await snapshot(one.notice, `${BODY}\n更新`);
  await extract(told, [{ college_id: one.cs, fields: { apply: APPLY } }]);
  expect(await programsOf(one.cs)).toHaveLength(3);
});

test("a second batch put in place of the first on a changed notice is a program of its own", async () => {
  const { cs, notice, snapshot: first } = await setUp("replaced.edu.cn");
  await extract(first, [{ college_id: cs, fields: { apply: APPLY } }]);
  const text = "第二批报名时间：2026年6月20日8:00至6月27日17:00。";
  const { snapshot_id: second } = await snapshot(notice, text);
  await extract(second, [
    {
      college_id: cs,
      name: "第二批",
      fields: {
        apply: {
          value: {
            start: { date: "2026-06-20", time: "08:00" },
            end: { date: "2026-06-27", time: "17:00" },
          },
          ...sure(text),
        },
      },
      checked: ["new"],
    },
  ]);
  const [batch1, batch2] = await programsOf(cs);
  expect(batch1.apply_deadline).toEqual(new Date("2026-06-14T17:00+08:00"));
  expect(batch2.name).toBe("第二批");
  // Changed again, it is still about the second batch, which the first has stopped before.
  const { snapshot_id: third } = await snapshot(notice, `${text}\n更新`);
  await extract(third, [
    {
      college_id: cs,
      kind: "pre_recommendation",
      fields: {
        apply: { value: { start: { date: "2026-06-20", time: "08:00" } }, ...sure(text) },
      },
      checked: ["new"],
    },
  ]);
  expect(await programsOf(cs)).toHaveLength(2);
  const resumed = await db
    .selectFrom("program_versions")
    .select("program_id")
    .where("snapshot_id", "=", third)
    .execute();
  expect(resumed).toEqual([{ program_id: batch2.id }]);
  // An extra call between the two is neither.
  const extra = "增补报名时间：2026年6月16日8:00至6月18日17:00。";
  const { snapshot_id: fourth } = await snapshot(notice, extra);
  await extract(fourth, [
    {
      college_id: cs,
      name: "增补",
      fields: {
        apply: {
          value: {
            start: { date: "2026-06-16", time: "08:00" },
            end: { date: "2026-06-18", time: "17:00" },
          },
          ...sure(extra),
        },
      },
      checked: ["new"],
    },
  ]);
  expect((await programsOf(cs)).map((p) => [p.name, p.apply_deadline])).toEqual([
    ["2026 年夏令营", new Date("2026-06-14T17:00+08:00")],
    ["第二批", new Date("2026-06-27T17:00+08:00")],
    ["增补", new Date("2026-06-18T17:00+08:00")],
  ]);
});

test("only a call surely taking applications at another time is another batch", async () => {
  for (const [host, before, end, after, start, role] of [
    [
      "list.edu.cn",
      "报名截止6月14日17:00。",
      { date: "2026-06-14", time: "17:00" },
      "6月20日起确认参加。",
      { date: "2026-06-20" },
      "result",
    ],
    [
      "third.edu.cn",
      "报名6月中旬截止。",
      { month: "2026-06", part: "mid" },
      "报名时间6月12日至15日。",
      { date: "2026-06-12" },
      "call",
    ],
    [
      "about.edu.cn",
      "报名6月14日前后截止。",
      { date: "2026-06-14", mark: "about" },
      "报名时间6月14日至16日。",
      { date: "2026-06-14" },
      "call",
    ],
    [
      "opens.edu.cn",
      "报名截止6月14日17:00。",
      { date: "2026-06-14", time: "17:00" },
      "6月15日前后开始报名。",
      { date: "2026-06-15", mark: "about" },
      "call",
    ],
  ] as const) {
    const { cs, notice } = await setUp(host);
    const { snapshot_id: first } = await snapshot(notice, before);
    await extract(first, [
      { college_id: cs, fields: { apply: { value: { end }, ...sure(before) } } },
    ]);
    const { snapshot_id: second } = await snapshot(notice, after);
    await extract(second, [
      {
        college_id: cs,
        role,
        fields: { apply: { value: { start }, ...sure(after) } },
        checked: ["new"],
      },
    ]);
    expect(await programsOf(cs)).toHaveLength(1);
  }
});

// The review page (design §12.2).

async function pendingOf(snapshotId: number) {
  return db
    .selectFrom("review_items")
    .select(["id", "reason", "key", "program_id"])
    .where("snapshot_id", "=", snapshotId)
    .where("status", "=", "pending")
    .orderBy("id")
    .execute();
}

async function accept(id: number, decision: object = {}, as = editor) {
  return v1["review-items"][":id"].accept.$post({ param: { id: String(id) }, json: decision }, as);
}

test("a deadline let through on a duplicate waits again once merged into a window it reverses", async () => {
  const { cs, notice, snapshot: first } = await setUp("reversed-merge.edu.cn");
  await extract(first, [{ college_id: cs, fields: { apply: APPLY } }]);
  const second = await noticeOn(notice, "2026-05-19", `${BODY}\n报名截止5月下旬`);
  const end = { month: "2026-05", part: "late" as const };
  await extract(second, [
    { college_id: cs, fields: { apply: doubtful({ end }, "报名截止5月下旬") } },
  ]);
  const [original] = await programsOf(cs);
  const [flagged, unsure] = await pendingOf(second);
  expect([flagged.reason, unsure.reason]).toEqual(["possible_duplicate", "low_confidence"]);
  expect((await accept(unsure.id)).status).toBe(204);

  expect((await accept(flagged.id, { program_id: original.id })).status).toBe(204);
  expect(await fieldsOf(original.id)).toMatchObject({ "apply:end": APPLY.value.end });
  expect(await reviewOf(second)).toContainEqual({
    reason: "implausible",
    key: "apply:end",
    program_id: original.id,
  });
});

test("an end let through on a duplicate, its start still waiting, is checked against the one that stays", async () => {
  const { cs, notice, snapshot: first } = await setUp("reversed-half.edu.cn");
  const event = {
    value: { start: { date: "2026-07-06" }, end: { date: "2026-07-09" } },
    ...sure("活动于7月6日至9日在本院举行。"),
  };
  await extract(first, [{ college_id: cs, fields: { apply: APPLY, event } }]);
  const second = await noticeOn(notice, "2026-05-19", `${BODY}\n活动改为7月1日至3日`);
  const moved = doubtful(
    { start: { date: "2026-07-01" }, end: { date: "2026-07-03" } },
    "活动改为7月1日至3日",
  );
  await extract(second, [{ college_id: cs, fields: { apply: APPLY, event: moved } }]);
  const [original] = await programsOf(cs);
  const pending = await pendingOf(second);
  expect(pending.map((item) => [item.reason, item.key])).toEqual([
    ["possible_duplicate", null],
    ["low_confidence", "event:start"],
    ["low_confidence", "event:end"],
  ]);
  expect((await accept(pending[2].id)).status).toBe(204);

  expect((await accept(pending[0].id, { program_id: original.id })).status).toBe(204);
  expect(await fieldsOf(original.id)).toMatchObject({
    "event:start": event.value.start,
    "event:end": event.value.end,
  });
  expect(await reviewOf(second)).toContainEqual({
    reason: "implausible",
    key: "event:end",
    program_id: original.id,
  });
});

test("what people decided about a duplicate's fields stays decided through merges", async () => {
  const { cs, notice, snapshot: first } = await setUp("decided.edu.cn");
  await extract(first, [{ college_id: cs, fields: { apply: APPLY } }]);
  const [original] = await programsOf(cs);
  const second = await noticeOn(notice, "2026-05-19", `${BODY}\n名额100人`);
  await extract(second, [
    {
      college_id: cs,
      fields: {
        apply: APPLY,
        quota: doubtful("100人", "名额100人"),
        benefits: doubtful(["报销路费"], "活动于7月6日至9日在本院举行"),
      },
    },
  ]);
  const third = await noticeOn(notice, "2026-05-19", `${BODY}\n第三版`);
  await extract(third, [{ college_id: cs, fields: { apply: APPLY } }]);
  const [, , last] = await programsOf(cs);
  const [duplicate, quota, benefits] = await pendingOf(second);
  expect((await accept(quota.id)).status).toBe(204);
  const rejected = await v1["review-items"][":id"].reject.$post(
    { param: { id: String(benefits.id) } },
    editor,
  );
  expect(rejected.status).toBe(204);

  // The second notice's program goes into the third's, and that one into the first's.
  expect((await accept(duplicate.id, { program_id: last.id })).status).toBe(204);
  const [again] = await pendingOf(third);
  expect(again.program_id).toBe(last.id);
  expect((await accept(again.id, { program_id: original.id })).status).toBe(204);
  expect(await pendingOf(second)).toEqual([]);
  const fields = await fieldsOf(original.id);
  expect(fields.quota).toBe("100人");
  expect(fields.benefits).toBeUndefined();
});

test("a notice's value let over an edit on a duplicate stays over it once merged", async () => {
  const { cs, notice, snapshot: first } = await setUp("overridden.edu.cn");
  await extract(first, [{ college_id: cs, fields: { apply: APPLY } }]);
  const [original] = await programsOf(cs);
  const second = await noticeOn(notice, "2026-05-19", `${BODY}\n名额100人`);
  await extract(second, [
    { college_id: cs, fields: { apply: APPLY, quota: { value: "100人", ...sure("名额100人") } } },
  ]);
  const [, copy] = await programsOf(cs);
  const set = (quota: string) =>
    v1.programs[":id"].$patch(
      {
        param: { id: String(copy.id) },
        json: {
          changes: [{ field: "quota", value: quota }],
          reason: "原文写的",
          basis: "https://overridden.edu.cn/1.htm",
        },
      },
      editor,
    );
  expect((await set("90人")).status).toBe(200);
  const third = await noticeOn(notice, "2026-05-20", `${BODY}\n名额120人`);
  await extract(third, [
    {
      program_id: copy.id,
      college_id: cs,
      role: "update",
      fields: { quota: { value: "120人", ...sure("名额120人") } },
    },
  ]);
  const [conflict] = await pendingOf(third);
  expect((await accept(conflict.id)).status).toBe(204);
  const again = await set("130人");
  if (again.status !== 200) throw new Error("Edit failed");
  const [edit] = (await again.json()).edits;

  const [duplicate] = await pendingOf(second);
  expect((await accept(duplicate.id, { program_id: original.id })).status).toBe(204);
  expect((await fieldsOf(original.id)).quota).toBe("130人");
  const reverted = await v1.edits[":id"].revert.$post({ param: { id: String(edit.id) } }, editor);
  expect(reverted.status).toBe(200);
  expect((await fieldsOf(original.id)).quota).toBe("120人");
  expect(await pendingOf(third)).toEqual([]);
});

test("an accepted field goes on the table from its version, a rejected one doesn't", async () => {
  const { cs, snapshot: snap } = await setUp("r1.edu.cn");
  await extract(snap, [
    {
      college_id: cs,
      fields: {
        apply: APPLY,
        quota: { value: "100 人", ...sure("拟招收100人") },
        contacts: { value: ["张老师"], evidence: APPLY.evidence, confidence: 0.3 },
      },
    },
  ]);
  const [program] = await programsOf(cs);
  const [quota, contacts] = await pendingOf(snap);

  const list = await v1["review-items"].$get({ query: { reason: "low_confidence" } }, editor);
  if (list.status !== 200) throw new Error("List failed");
  const listed = await list.json();
  expect(listed.reason).toBe("low_confidence");
  expect(listed.counts.evidence_not_found).toBeGreaterThan(0);
  expect(listed.items.find((item) => item.id === contacts.id)).toEqual(
    expect.objectContaining({
      id: contacts.id,
      program: {
        id: program.id,
        name: "2026 年夏令营",
        college: "计算机学院",
        school: "r1.edu.cn",
        times: [
          { field: "apply:end", value: APPLY.value.end },
          { field: "apply:start", value: APPLY.value.start },
        ],
      },
      field: {
        key: "contacts",
        version: 1,
        value: ["张老师"],
        evidence: APPLY.evidence,
        confidence: 0.3,
        current: null,
      },
      extracted: null,
    }),
  );

  expect((await accept(contacts.id, { program_id: program.id })).status).toBe(400);
  expect((await accept(contacts.id)).status).toBe(204);
  const reject = v1["review-items"][":id"].reject;
  expect((await reject.$post({ param: { id: String(quota.id) } }, editor)).status).toBe(204);
  expect((await accept(quota.id)).status).toBe(409);
  expect(await fieldsOf(program.id)).toMatchObject({ contacts: ["张老师"] });
  expect((await fieldsOf(program.id)).quota).toBeUndefined();
  const version = await db
    .selectFrom("program_versions")
    .select("changes")
    .where("program_id", "=", program.id)
    .executeTakeFirstOrThrow();
  expect(version.changes).toContain("contacts");
  const decided = await db
    .selectFrom("review_items")
    .select(["status", "resolved_by"])
    .where("id", "in", [contacts.id, quota.id])
    .orderBy("id")
    .execute();
  expect(decided.map((row) => row.status)).toEqual(["rejected", "accepted"]);
  expect(decided[0].resolved_by).not.toBeNull();
  const audit = await db
    .selectFrom("audit_log")
    .select(["action", "target_id"])
    .where("target_type", "=", "review_item")
    .where("target_id", "in", [contacts.id, quota.id])
    .orderBy("target_id")
    .execute();
  expect(audit).toEqual([
    { action: "reject", target_id: quota.id },
    { action: "accept", target_id: contacts.id },
  ]);
});

test("accepting a conflict puts the version's value over a person's", async () => {
  const { cs, notice, snapshot: snap } = await setUp("r2.edu.cn");
  await extract(snap, [{ college_id: cs, fields: { apply: APPLY } }]);
  const [program] = await programsOf(cs);
  const edit = await v1.programs[":id"].$patch(
    {
      param: { id: String(program.id) },
      json: {
        changes: [{ field: "quota", value: "20 人" }],
        reason: "原文写的",
        basis: "https://r2.edu.cn/1.htm",
      },
    },
    editor,
  );
  expect(edit.status).toBe(200);
  const { snapshot_id: second } = await snapshot(notice, `${BODY}\n拟招收30人`);
  await extract(second, [
    {
      program_id: program.id,
      college_id: cs,
      fields: { quota: { value: "30 人", ...sure("拟招收30人") } },
    },
  ]);
  const [conflict] = await pendingOf(second);
  expect(conflict.reason).toBe("conflicts_edit");

  expect((await accept(conflict.id)).status).toBe(204);
  const shown = await v1.programs[":id"].$get({ param: { id: String(program.id) } }, member);
  if (shown.status !== 200) throw new Error("Detail failed");
  const { fields } = await shown.json();
  expect(fields.find(({ field }) => field === "quota")).toMatchObject({
    value: "30 人",
    version: { number: 2 },
  });
});

test("a program that couldn't be placed is merged where the reviewer says", async () => {
  const { cs, se, notice, snapshot: snap } = await setUp("r3.edu.cn");
  await extract(snap, [{ college_id: se, fields: { apply: APPLY } }]);
  const [existing] = await programsOf(se);
  const { snapshot_id: second } = await snapshot(notice, `${BODY}\n第二轮`);
  await extract(second, [
    { college_id: cs, cohort: 2030, fields: { apply: APPLY } },
    {
      college_id: cs,
      program_id: 999_999,
      fields: { quota: { value: "10 人", ...sure("报名时间") } },
    },
  ]);
  const [cohort, unknown] = await pendingOf(second);

  const other = await setUp("r3x.edu.cn");
  expect((await accept(cohort.id)).status).toBe(400);
  expect((await accept(cohort.id, { college_id: other.cs, cohort: 2027 })).status).toBe(404);
  expect(
    (await accept(cohort.id, { program_id: existing.id, college_id: cs, cohort: 2027 })).status,
  ).toBe(400);
  expect((await accept(cohort.id, { college_id: cs, cohort: 2027 })).status).toBe(204);
  const [created] = await programsOf(cs);
  expect(created).toMatchObject({ cohort: 2027, kind: "summer_camp" });
  expect(await fieldsOf(created.id)).toHaveProperty("apply:end");

  expect((await accept(unknown.id, { program_id: existing.id })).status).toBe(204);
  expect(await fieldsOf(existing.id)).toMatchObject({ quota: "10 人" });
  const versions = await db
    .selectFrom("program_versions")
    .select("snapshot_id")
    .where("program_id", "=", existing.id)
    .orderBy("number")
    .execute();
  expect(versions.map((v) => v.snapshot_id)).toEqual([snap, second]);
});

test("a duplicate is merged into the original and deleted", async () => {
  const { cs, notice, snapshot: snap } = await setUp("r4.edu.cn");
  await extract(snap, [{ college_id: cs, fields: { apply: APPLY } }]);
  const second = await noticeOn(notice, "2026-05-19", `${BODY}\n第二批`);
  await extract(second, [
    {
      college_id: cs,
      fields: {
        apply: APPLY,
        contacts: { value: ["李老师"], evidence: APPLY.evidence, confidence: 0.3 },
      },
    },
  ]);
  const [original, duplicate] = await programsOf(cs);
  const [flagged, unsure] = await pendingOf(second);
  expect([flagged.reason, unsure.reason]).toEqual(["possible_duplicate", "low_confidence"]);

  expect((await accept(flagged.id, { program_id: duplicate.id })).status).toBe(404);
  // A person's edit goes along.
  const edited = await v1.programs[":id"].$patch(
    {
      param: { id: String(duplicate.id) },
      json: {
        changes: [{ field: "quota", value: "20 人" }],
        reason: "原文写的",
        basis: "https://r4.edu.cn/1.htm",
      },
    },
    editor,
  );
  expect(edited.status).toBe(200);
  // Feedback goes along; of one person's on the same place of both, the later stands.
  for (const [id, reason] of [
    [original.id, "先提的"],
    [duplicate.id, "后提的"],
  ] as const) {
    const json = { kind: "problem", field: "quota", reason } as const;
    const given = await v1.programs[":id"].feedback.$post(
      { param: { id: String(id) }, json },
      member,
    );
    expect(given.status).toBe(201);
  }
  expect((await accept(flagged.id, { program_id: original.id })).status).toBe(204);
  expect(await fieldsOf(original.id)).toMatchObject({ quota: "20 人" });
  expect(await programsOf(cs)).toHaveLength(2);
  const feedback = await db
    .selectFrom("feedback")
    .select(["program_id", "reason", "status"])
    .where("program_id", "in", [original.id, duplicate.id])
    .orderBy("id")
    .execute();
  expect(feedback).toEqual([
    { program_id: original.id, reason: "先提的", status: "withdrawn" },
    { program_id: original.id, reason: "后提的", status: "pending" },
  ]);
  const gone = await db
    .selectFrom("programs")
    .select("deleted_at")
    .where("id", "=", duplicate.id)
    .executeTakeFirstOrThrow();
  expect(gone.deleted_at).not.toBeNull();
  const versions = await db
    .selectFrom("program_versions")
    .select("snapshot_id")
    .where("program_id", "=", original.id)
    .orderBy("number")
    .execute();
  expect(versions.map((v) => v.snapshot_id)).toEqual([snap, second]);
  // The duplicate's unsure field waits again, on the original.
  expect((await pendingOf(second)).map((item) => [item.reason, item.program_id])).toEqual([
    ["low_confidence", original.id],
  ]);
  // Its notice, changed, is about the original.
  const { notice_id } = await db
    .selectFrom("snapshots")
    .select("notice_id")
    .where("id", "=", second)
    .executeTakeFirstOrThrow();
  const { snapshot_id: third } = await snapshot(notice_id, `${BODY}\n第二批\n更新`);
  await extract(third, [{ college_id: cs, fields: { apply: APPLY } }]);
  expect(await reviewOf(third)).toEqual([]);
  const resumed = await db
    .selectFrom("program_versions")
    .select("program_id")
    .where("snapshot_id", "=", third)
    .execute();
  expect(resumed).toEqual([{ program_id: original.id }]);
});

test("a merged program's links lead to the program it ended up in", async () => {
  const { cs, notice, snapshot: first } = await setUp("merged.edu.cn");
  await extract(first, [{ college_id: cs, fields: { apply: APPLY } }]);
  const flagged = [];
  for (const text of ["第二版", "第三版"]) {
    const second = await noticeOn(notice, "2026-05-19", `${BODY}\n${text}`);
    await extract(second, [{ college_id: cs, fields: { apply: APPLY } }]);
    flagged.push(...(await pendingOf(second)));
  }
  const [original, second, third] = await programsOf(cs);
  expect((await accept(flagged[0].id, { program_id: third.id })).status).toBe(204);
  expect((await accept(flagged[1].id, { program_id: original.id })).status).toBe(204);
  for (const { id } of [second, third]) {
    const res = await v1.programs[":id"].$get({ param: { id: String(id) } }, member);
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe(`/api/v1/programs/${original.id}`);
    expect(await res.json()).toEqual({ merged_into: original.id });
  }
});

test("a reviewer puts an item right where it is asked", async () => {
  const { cs, snapshot: snap } = await setUp("r8.edu.cn");
  const event = {
    value: { start: { date: "2026-07-06" }, end: { date: "2026-07-09" } },
    evidence: APPLY.evidence,
    confidence: 0.3,
  };
  await extract(snap, [{ college_id: cs, fields: { event } }]);
  const [program] = await programsOf(cs);
  const pending = await pendingOf(snap);
  const itemOf = (key: string | null) =>
    pending.find((item) => item.key === key) ?? expect.fail(`Nothing asks about ${key}`);

  // Both ends at once: the other one waits no longer either.
  const start = itemOf("event:start");
  const changes = [
    { field: "event:start", value: { date: "2026-07-07" } },
    { field: "event:end", value: { date: "2026-07-08" } },
  ];
  expect((await correct(start.id, changes, member)).status).toBe(403);
  expect((await correct(start.id, [changes[1], changes[1]])).status).toBe(400);
  expect((await correct(start.id, changes)).status).toBe(204);
  expect(await fieldsOf(program.id)).toMatchObject({
    "event:start": { date: "2026-07-07" },
    "event:end": { date: "2026-07-08" },
  });
  expect((await pendingOf(snap)).map((item) => item.reason)).toEqual(["no_deadline"]);
  const edit = await db
    .selectFrom("edits")
    .innerJoin("programs", "programs.id", "edits.program_id")
    .innerJoin("program_versions as v", "v.program_id", "programs.id")
    .innerJoin("snapshots", "snapshots.id", "v.snapshot_id")
    .innerJoin("notices", "notices.id", "snapshots.notice_id")
    .select(["edits.basis", "notices.url"])
    .where("edits.program_id", "=", program.id)
    .executeTakeFirstOrThrow();
  expect(edit.basis).toBe(edit.url);

  // A deadline is what the notice was said not to give.
  const { id } = itemOf(null);
  const opening = { field: "apply:start", value: { date: "2026-06-01" } };
  expect((await correct(id, [opening])).status).toBe(400);
  expect(await fieldsOf(program.id)).not.toHaveProperty("apply:start");
  const deadline = { field: "apply:end", value: { date: "2026-06-30" } };
  expect((await correct(id, [opening, deadline])).status).toBe(204);
  expect(await fieldsOf(program.id)).toMatchObject({ "apply:end": deadline.value });
  expect(await pendingOf(snap)).toEqual([]);
  expect((await correct(id, [deadline])).status).toBe(409);
});

test("an admin merges a program into any of its school, which keeps its own of a shared notice", async () => {
  const { cs, notice, snapshot: shared } = await setUp("r9.edu.cn");
  const elsewhere = await setUp("r10.edu.cn");
  await extract(elsewhere.snapshot, [{ college_id: elsewhere.cs, fields: { apply: APPLY } }]);
  const quota = (value: string) => ({ value, evidence: APPLY.evidence, confidence: 1 });
  await extract(shared, [
    { college_id: cs, kind: "pre_recommendation", fields: { apply: APPLY, quota: quota("甲") } },
    { college_id: cs, kind: "september_round", fields: { apply: APPLY, quota: quota("乙") } },
  ]);
  const [kept, extra] = await programsOf(cs);
  const later = await noticeOn(notice, "2026-06-20", `${BODY}\n复试安排`);
  const event = {
    value: { start: { date: "2026-07-06" }, end: { date: "2026-07-09" } },
    evidence: APPLY.evidence,
    confidence: 1,
  };
  await extract(later, [
    { program_id: extra.id, college_id: cs, kind: "september_round", fields: { event } },
  ]);

  const param = { id: String(extra.id) };
  const targets = await v1.programs[":id"]["merge-targets"].$get({ param }, admin);
  if (targets.status !== 200) throw new Error("Targets failed");
  expect((await targets.json()).programs.map((p) => p.id)).toEqual([kept.id]);
  const [other] = await programsOf(elsewhere.cs);
  const merge = (into: number, as = admin) =>
    v1.programs[":id"].merge.$post({ param, json: { into } }, as);
  expect((await merge(kept.id, editor)).status).toBe(403);
  expect((await merge(other.id)).status).toBe(404);
  expect((await merge(extra.id)).status).toBe(404);
  expect((await merge(kept.id)).status).toBe(204);
  expect((await merge(kept.id)).status).toBe(404);

  expect(await fieldsOf(kept.id)).toMatchObject({
    quota: "甲",
    "event:end": { date: "2026-07-09" },
  });
  const versions = await db
    .selectFrom("program_versions")
    .select(["number", "snapshot_id"])
    .where("program_id", "=", kept.id)
    .orderBy("number")
    .execute();
  expect(versions).toEqual([
    { number: 1, snapshot_id: shared },
    { number: 2, snapshot_id: later },
  ]);
  expect((await v1.programs[":id"].$get({ param }, member)).status).toBe(308);
});

test("an unsure field is no longer asked about once a later notice gives it", async () => {
  const { cs, notice, snapshot: snap } = await setUp("r7.edu.cn");
  await extract(snap, [
    {
      college_id: cs,
      fields: { quota: { value: "100 人", evidence: APPLY.evidence, confidence: 0.3 } },
    },
  ]);
  const [program] = await programsOf(cs);
  const asked = { reason: "low_confidence", key: "quota", program_id: program.id };
  expect(await reviewOf(snap)).toContainEqual(asked);
  const later = await noticeOn(notice, "2026-06-01", "名额80人。");
  await extract(later, [
    {
      program_id: program.id,
      college_id: cs,
      role: "update",
      fields: { quota: { value: "80人", ...sure("名额80人") } },
    },
  ]);

  expect(await reviewOf(snap)).not.toContainEqual(asked);
  expect(await fieldsOf(program.id)).toEqual({ quota: "80人" });
});

test("an admin deletes a program with a reason, and what waits on it is closed", async () => {
  const { cs, snapshot: snap } = await setUp("r6.edu.cn");
  const unsure = { value: ["软件工程"], evidence: APPLY.evidence, confidence: 0.3 };
  await extract(snap, [{ college_id: cs, fields: { majors: unsure } }]);
  const [program] = await programsOf(cs);
  const param = { id: String(program.id) };
  const remove = (as: typeof admin, reason = "学校评定本校学生推免资格的办法") =>
    v1.programs[":id"].$delete({ param, json: { reason } }, as);
  expect((await remove(editor)).status).toBe(403);
  expect((await remove(admin, " ")).status).toBe(400);
  expect((await remove(admin)).status).toBe(204);
  expect((await v1.programs[":id"].$get({ param }, member)).status).toBe(404);
  expect(await pendingOf(snap)).toEqual([]);
  const audit = await db
    .selectFrom("audit_log")
    .select(["action", "detail"])
    .where("target_type", "=", "program")
    .where("target_id", "=", program.id)
    .executeTakeFirstOrThrow();
  expect(audit).toMatchObject({
    action: "delete",
    detail: { reason: "学校评定本校学生推免资格的办法" },
  });
  expect((await remove(admin)).status).toBe(404);
});

test("only L3 and up see and decide the items", async () => {
  const { cs, snapshot: snap } = await setUp("r5.edu.cn");
  await extract(snap, [{ college_id: cs, fields: {} }]);
  const [item] = await pendingOf(snap);
  expect((await v1["review-items"].$get({ query: {} }, member)).status).toBe(403);
  expect((await accept(item.id, {}, member)).status).toBe(403);
  const reject = v1["review-items"][":id"].reject;
  expect((await reject.$post({ param: { id: String(item.id) } }, member)).status).toBe(403);
});
