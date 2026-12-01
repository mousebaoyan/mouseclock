import { sql, type Kysely, type Transaction } from "kysely";
import type { Actor } from "../../platform/access.ts";
import type { DB, Json, JsonObject } from "../../../db/types.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { unix } from "../../platform/http.ts";
import { hashToken, newToken } from "../../platform/tokens.ts";
import type {
  ApplyValue,
  AttachmentFailureKind,
  Evidence,
  Kind,
  Role,
  TimeValue,
} from "../programs/schemas.ts";
import type {
  AttachmentFailure,
  AttachmentInfo,
  ExtractedProgram,
  NoticeFailure,
  Usage,
} from "./schemas.ts";
import {
  applyOf,
  applyStored,
  createProgram,
  nameAfterCall,
  storedEnds,
  toStoredFields,
  type StoredField,
} from "../programs/service.ts";
import { beijingYear, deadlineOf, inOrder, startOf } from "../programs/time.ts";
import type { Failure, ListedItem } from "../sources/schemas.ts";
import { announceNews } from "../reminders/follows.ts";
import { finishProbe, finishSourceCrawl, leaseProbes, leaseSources } from "../sources/service.ts";
import { recordAudit } from "../../platform/audit.ts";

// How long the crawler has to report on work before it is handed out again (api.md §6).
const LEASE_MS = 2 * 3600_000;
// Design §7.3: a round a day from 18:00 Beijing time, when the model platform's off-peak prices
// start.
const ROUND_HOUR_UTC = 10;
export const BUSY_MONTHS = new Set([3, 4, 5, 6, 7, 8, 9, 12, 1]);
// Notices of programs still open are fetched again in each round to catch changes (design §7.4);
// those without a deadline, for this long after the program appeared.
const UNDATED_RECHECK_MS = 90 * 24 * 3600_000;
const MAX_SOURCES = 50;
const MAX_PROBES = 5;

export const PURPOSES = ["screening", "extraction", "probe"] as const;
export type Purpose = (typeof PURPOSES)[number];

// Made by the owner in the system settings (design §6.2), or for a local crawler with
// `pnpm crawler-token`, which no one logs in for. The token is shown once: only its SHA-256 is
// kept.
export async function createCrawlerToken(name: string, owner?: Actor) {
  const token = newToken();
  await db.transaction().execute(async (trx) => {
    const { id } = await trx
      .insertInto("crawler_tokens")
      .values({ name, token_hash: hashToken(token) })
      .returning("id")
      .executeTakeFirstOrThrow();
    if (owner) {
      await recordAudit(trx, {
        user_id: owner.user_id,
        action: "create",
        target_type: "crawler_token",
        target_id: id,
        detail: { via: owner.via, name },
      });
    }
  });
  return token;
}

export async function listCrawlerTokens() {
  const rows = await db
    .selectFrom("crawler_tokens")
    .select(["id", "name", "created_at", "last_seen_at", "revoked_at"])
    .orderBy("id", "desc")
    .execute();
  return rows.map((row) => ({
    ...row,
    created_at: unix(row.created_at),
    last_seen_at: row.last_seen_at && unix(row.last_seen_at),
    revoked_at: row.revoked_at && unix(row.revoked_at),
  }));
}

// A revoked token stops working at once: every request looks it up (crawlerTokenId).
export async function revokeCrawlerToken(owner: Actor, id: number) {
  await db.transaction().execute(async (trx) => {
    const token = await trx
      .selectFrom("crawler_tokens")
      .select(["name", "revoked_at"])
      .where("id", "=", id)
      .forUpdate()
      .executeTakeFirst();
    if (!token) throw new AppError(404, "not_found", "令牌不存在");
    if (token.revoked_at) throw new AppError(409, "already_revoked", "这个令牌已经作废了");
    await trx
      .updateTable("crawler_tokens")
      .set({ revoked_at: new Date() })
      .where("id", "=", id)
      .execute();
    await recordAudit(trx, {
      user_id: owner.user_id,
      action: "revoke",
      target_type: "crawler_token",
      target_id: id,
      detail: { via: owner.via, name: token.name },
    });
  });
}

export async function crawlerTokenId(token: string) {
  const row = await db
    .selectFrom("crawler_tokens")
    .select("id")
    .where("token_hash", "=", hashToken(token))
    .where("revoked_at", "is", null)
    .executeTakeFirst();
  return row?.id ?? null;
}

// When the latest round began: a source or notice not done since is due.
function roundStart(now: Date) {
  const start = new Date(now);
  start.setUTCHours(ROUND_HOUR_UTC, 0, 0, 0);
  if (start > now) start.setUTCDate(start.getUTCDate() - 1);
  return start;
}

export async function takeWork(tokenId: number, now: Date) {
  const leaseEnd = new Date(now.getTime() + LEASE_MS);
  return db.transaction().execute(async (trx) => {
    await trx
      .updateTable("crawler_tokens")
      .set({ last_seen_at: now })
      .where("id", "=", tokenId)
      .execute();

    const sources = await leaseSources(trx, now, roundStart(now), leaseEnd, MAX_SOURCES);
    const probes = await leaseProbes(trx, now, leaseEnd, MAX_PROBES);

    return { sources, probes };
  });
}

async function assertSource(trx: Transaction<DB>, sourceId: number) {
  const source = await trx
    .selectFrom("sources")
    .select("id")
    .where("id", "=", sourceId)
    .executeTakeFirst();
  if (!source) throw new AppError(404, "not_found", "来源不存在");
}

async function recordUsage(
  trx: Transaction<DB>,
  purpose: Purpose,
  refs: { source_id?: number; snapshot_id?: number; probe_id?: number },
  usage: Usage[],
) {
  if (usage.length === 0) return;
  await trx
    .insertInto("model_calls")
    .values(usage.map((u) => ({ purpose, ...refs, ...u })))
    .execute();
}

// Saves what the list showed and returns the source's notices that still need work: new ones
// to screen; screened-in ones whose latest snapshot isn't extracted, which a round cut short or a
// failed extraction leaves behind, a changed page's too; and those of programs still open, not
// fetched in this round yet (design §7.4).
export async function recordListing(sourceId: number, items: ListedItem[]) {
  const now = new Date();
  return db.transaction().execute(async (trx) => {
    await assertSource(trx, sourceId);
    const inserted =
      items.length === 0
        ? []
        : await trx
            .insertInto("notices")
            .values(
              items.map((item) => ({
                source_id: sourceId,
                url: item.url,
                title: item.title,
                published_on: item.published_on ?? null,
              })),
            )
            .onConflict((oc) => oc.columns(["source_id", "url"]).doNothing())
            .returning("id")
            .execute();
    const pending = await trx
      .selectFrom("notices as n")
      .select(["n.id", "n.url", "n.title", "n.published_on", "n.screening_score"])
      .where("n.source_id", "=", sourceId)
      .where("n.removed_at", "is", null)
      .where((eb) =>
        eb.or([
          eb("n.screening_score", "is", null),
          eb.and([
            eb("n.screened_in", "=", true),
            eb(
              eb
                .selectFrom("snapshots as s")
                .select("s.extracted_at")
                .whereRef("s.notice_id", "=", "n.id")
                .orderBy("s.id", "desc")
                .limit(1),
              "is",
              null,
            ),
          ]),
          eb.and([
            eb("n.checked_at", "<", roundStart(now)),
            eb.exists(
              eb
                .selectFrom("snapshots as s")
                .innerJoin("program_versions as v", "v.snapshot_id", "s.id")
                .innerJoin("programs as p", "p.id", "v.program_id")
                .select("p.id")
                .whereRef("s.notice_id", "=", "n.id")
                .where("p.deleted_at", "is", null)
                .where((qb) =>
                  qb.or([
                    qb("p.apply_deadline", ">", now),
                    qb.and([
                      qb("p.apply_deadline", "is", null),
                      qb("p.created_at", ">", new Date(now.getTime() - UNDATED_RECHECK_MS)),
                    ]),
                  ]),
                ),
            ),
          ]),
        ]),
      )
      // The earliest published first, as a program's notices came out (design §8.4); a listing
      // page has the latest first.
      .orderBy("n.published_on")
      .orderBy("n.id")
      .execute();
    return {
      new_count: inserted.length,
      pending: pending.map(({ screening_score, ...notice }) => ({
        ...notice,
        step: screening_score === null ? ("screen" as const) : ("fetch" as const),
      })),
    };
  });
}

export async function recordScreening(
  sourceId: number,
  results: { notice_id: number; score: number; screened_in: boolean }[],
  usage: Usage[],
) {
  await db.transaction().execute(async (trx) => {
    await assertSource(trx, sourceId);
    const rows = results.map(
      (r) => sql`(${r.notice_id}::integer, ${r.score}::real, ${r.screened_in}::boolean)`,
    );
    await sql`
      UPDATE notices SET screening_score = v.score, screened_in = v.screened_in
      FROM (VALUES ${sql.join(rows)}) AS v (id, score, screened_in)
      WHERE notices.id = v.id AND notices.source_id = ${sourceId}
    `.execute(trx);
    await recordUsage(trx, "screening", { source_id: sourceId }, usage);
  });
}

// A new snapshot only when the words changed, the attachments' included (design §7.4).
export async function recordSnapshot(
  noticeId: number,
  submission: { fetched_at: Date; html: string; text: string; attachments: AttachmentInfo[] },
) {
  return db.transaction().execute(async (trx) => {
    const notice = await trx
      .selectFrom("notices")
      .select(["id", "source_id", "published_on"])
      .where("id", "=", noticeId)
      .forUpdate()
      .executeTakeFirst();
    if (!notice) throw new AppError(404, "not_found", "通知不存在");

    const latest = await trx
      .selectFrom("snapshots")
      .select(["id", "text", "extracted_at"])
      .where("notice_id", "=", noticeId)
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    const latestAttachments =
      latest &&
      (await trx
        .selectFrom("attachments")
        .select(["url", "text", "read_from_pictures", "failure"])
        .where("snapshot_id", "=", latest.id)
        .orderBy("position")
        .execute());
    const attachments = submission.attachments.map((a) =>
      "failure" in a
        ? { ...a, text: "", read_from_pictures: false, detail: a.detail ?? "" }
        : { ...a, failure: null, detail: "" },
    );
    // Each attachment's file goes with its address, and a file downloaded at last to a snapshot of
    // its own; words read from pictures make their evidence wait for review (design §7.4, §8.3).
    const unchanged =
      latest !== undefined &&
      latest.text === submission.text &&
      latestAttachments?.length === attachments.length &&
      latestAttachments.every(
        (a, i) =>
          a.url === attachments[i].url &&
          a.text === attachments[i].text &&
          a.read_from_pictures === attachments[i].read_from_pictures &&
          a.failure === attachments[i].failure,
      );

    const snapshot = unchanged
      ? latest
      : await trx
          .insertInto("snapshots")
          .values({
            notice_id: noticeId,
            fetched_at: submission.fetched_at,
            html: submission.html,
            text: submission.text,
          })
          .returning(["id", "extracted_at"])
          .executeTakeFirstOrThrow();
    if (!unchanged && attachments.length > 0) {
      await trx
        .insertInto("attachments")
        .values(attachments.map((a, position) => ({ snapshot_id: snapshot.id, position, ...a })))
        .execute();
    }
    await trx
      .updateTable("notices")
      .set({ checked_at: new Date(), removed_at: null })
      .where("id", "=", noticeId)
      .execute();

    const missing = await trx
      .selectFrom("attachments")
      .select("position")
      .where("snapshot_id", "=", snapshot.id)
      .where("data", "is", null)
      .orderBy("position")
      .execute();
    return {
      snapshot_id: snapshot.id,
      missing_files: missing.map((a) => a.position),
      extraction:
        snapshot.extracted_at === null
          ? await extractionContext(trx, notice.source_id, notice.published_on)
          : null,
    };
  });
}

// What extraction checks a notice against (design §8.2): the colleges of the school, and the
// school's programs for the cohorts a notice published that year can be about (§8.3).
// The cohorts a notice can be about run from the year it was published to two years on
// (design §8.3); a notice listed without a date counts as published today.
function noticeYear(publishedOn: string | null) {
  return publishedOn === null ? beijingYear(new Date()) : Number(publishedOn.slice(0, 4));
}

export async function extractionContext(
  trx: Kysely<DB>,
  sourceId: number,
  publishedOn: string | null,
) {
  const { school_id } = await trx
    .selectFrom("sources")
    .innerJoin("colleges", "colleges.id", "sources.college_id")
    .select("colleges.school_id")
    .where("sources.id", "=", sourceId)
    .executeTakeFirstOrThrow();
  const year = noticeYear(publishedOn);
  const colleges = await trx
    .selectFrom("colleges")
    .select(["id", "name"])
    .where("school_id", "=", school_id)
    .orderBy("id")
    .execute();
  const programs = await trx
    .selectFrom("programs as p")
    .innerJoin("colleges as c", "c.id", "p.college_id")
    .select([
      "p.id",
      "p.college_id",
      "p.cohort",
      "p.name",
      sql<Kind>`p.kind`.as("kind"),
      applyOf("p.id").as("apply"),
    ])
    .where("c.school_id", "=", school_id)
    .where("p.deleted_at", "is", null)
    .where("p.cohort", ">=", year)
    .where("p.cohort", "<=", year + 2)
    .orderBy("p.id")
    .execute();
  return { published_on: publishedOn, colleges, programs };
}

export async function storeAttachmentFile(snapshotId: number, position: number, data: Buffer) {
  const result = await db
    .updateTable("attachments")
    .set({ data })
    .where("snapshot_id", "=", snapshotId)
    .where("position", "=", position)
    .executeTakeFirst();
  if (result.numUpdatedRows === 0n) throw new AppError(404, "not_found", "附件不存在");
}

export async function markRemoved(noticeId: number) {
  const now = new Date();
  const result = await db
    .updateTable("notices")
    .set((eb) => ({ removed_at: eb.fn.coalesce("removed_at", eb.val(now)), checked_at: now }))
    .where("id", "=", noticeId)
    .executeTakeFirst();
  if (result.numUpdatedRows === 0n) throw new AppError(404, "not_found", "通知不存在");
}

export async function recordRun(run: {
  source_id: number;
  started_at: Date;
  finished_at: Date;
  failure?: Failure;
  detail?: string;
  listed: number;
  new_count: number;
  useful_count: number;
  notice_failures: NoticeFailure[];
  attachment_failures: AttachmentFailure[];
  attachment_failure_count: number;
  usage: (Usage & { purpose: "screening" | "extraction" })[];
}) {
  const { usage, ...rest } = run;
  await db.transaction().execute(async (trx) => {
    await assertSource(trx, run.source_id);
    // Sent again after a lost response, the same round is the same row, and its calls counted.
    const inserted = await trx
      .insertInto("crawl_runs")
      .values({
        ...rest,
        failure: run.failure ?? null,
        notice_failures: JSON.stringify(run.notice_failures),
        attachment_failures: JSON.stringify(run.attachment_failures),
      })
      .onConflict((oc) => oc.columns(["source_id", "started_at"]).doNothing())
      .returning("id")
      .executeTakeFirst();
    if (inserted && usage.length > 0) {
      await trx
        .insertInto("model_calls")
        .values(usage.map((u) => ({ ...u, source_id: run.source_id })))
        .execute();
    }
    // Followers hear of what the round brought (design §11.4), once.
    if (inserted) await announceNews(trx, { source_id: run.source_id });
    await finishSourceCrawl(trx, run.source_id, run.finished_at, run.failure === undefined);
  });
}

export async function recordProbe(
  probeId: number,
  {
    usage,
    ...result
  }: {
    items: ListedItem[];
    suggested_config?: Record<string, unknown>;
    failure?: Failure;
    detail?: string;
    usage: Usage[];
  },
) {
  await db.transaction().execute(async (trx) => {
    if (await finishProbe(trx, probeId, result)) {
      await recordUsage(trx, "probe", { probe_id: probeId }, usage);
    }
  });
}

// Fields less sure than this wait on the review page (design §8.3); the extraction experiments
// will settle the number (design §8.5).
const CONFIDENT = 0.7;

// Why something waits on the review page instead of going on the table (design §8.3, §8.4).
// Deciding on it means merging and versioning, so the items belong here rather than to review.
export type ReviewReason =
  // a field held back from a version
  | "evidence_not_found"
  | "evidence_in_picture"
  | "low_confidence"
  | "implausible"
  | "conflicts_edit"
  // a program from an extraction
  | "unknown_program"
  | "unknown_college"
  | "implausible_cohort"
  | "possible_duplicate"
  | "no_deadline"
  | "unparsed_date";

type ReviewItem = {
  reason: ReviewReason;
  snapshot_id: number;
  program_id?: number;
  version_id?: number;
  key?: string;
  payload: Json;
};

export async function holdForReview(trx: Transaction<DB>, items: ReviewItem[]) {
  if (items.length === 0) return;
  await trx
    .insertInto("review_items")
    .values(items.map((item) => ({ ...item, payload: JSON.stringify(item.payload) })))
    .execute();
}

// Quotes are looked up ignoring whitespace: extracted text and the model's copy of it break
// lines differently (design §8.3).
function squash(text: string) {
  return text.replace(/\s+/g, "");
}

// The texts a snapshot's evidence is looked up in: its body and its attachments, by position.
export type Docs = {
  body: string;
  attachments: {
    text: string;
    read_from_pictures: boolean;
    failure: AttachmentFailureKind | null;
  }[];
};

export function evidenceFound(docs: Docs, evidence: Evidence[]) {
  return evidence.every((e) => {
    const doc = e.attachment === undefined ? docs.body : docs.attachments.at(e.attachment)?.text;
    return doc !== undefined && squash(doc).includes(squash(e.quote));
  });
}

// The LLM may misread a picture, and its misreading is in the snapshot all the same (design §8.3).
function fromPictures(docs: Docs, evidence: Evidence[]) {
  return evidence.some(
    (e) => e.attachment !== undefined && docs.attachments.at(e.attachment)?.read_from_pictures,
  );
}

// Checks an extraction and merges each of its programs into versions (design §8.3, §8.4).
// Whatever can't go on the table as it is waits on the review page.
export async function recordExtraction(
  snapshotId: number,
  programs: ExtractedProgram[],
  usage: Usage[],
) {
  await db.transaction().execute(async (trx) => {
    const snapshot = await trx
      .selectFrom("snapshots as s")
      .innerJoin("notices as n", "n.id", "s.notice_id")
      .select(["s.extracted_at", "s.notice_id", "n.source_id", "n.published_on"])
      .where("s.id", "=", snapshotId)
      .forUpdate("s")
      .executeTakeFirst();
    if (!snapshot) throw new AppError(404, "not_found", "快照不存在");
    // Sent again after a lost response: the first one counted.
    if (snapshot.extracted_at) return;

    const docs = await docsOf(trx, snapshotId);
    const context = await extractionContext(trx, snapshot.source_id, snapshot.published_on);
    const year = noticeYear(snapshot.published_on);
    const held: ReviewItem[] = [];
    // The second model didn't see an attachment that wasn't read either (design §8.3).
    const unread = docs.attachments.some((a) => a.failure !== null);
    for (const given of await resumePrograms(trx, snapshot.notice_id, context.programs, programs)) {
      const program = unread
        ? { ...given, checked: given.checked?.filter((c) => c !== "no_deadline") }
        : given;
      for (const unresolved of program.unresolved_dates ?? []) {
        if (
          !evidenceFound(docs, unresolved.evidence) ||
          !unresolved.evidence.some((e) => squash(e.quote).includes(squash(unresolved.text)))
        )
          throw new AppError(400, "invalid_request", "未识别日期的原文与证据不符");
        const [field, edge] = unresolved.field.split(".");
        const interval =
          field === "apply"
            ? program.fields.apply
            : field === "event"
              ? program.fields.event
              : undefined;
        if (
          (edge === "start" && interval?.value.start !== undefined) ||
          (edge === "end" && interval?.value.end !== undefined)
        ) {
          throw new AppError(400, "invalid_request", "未识别的时间不能同时提交换算值");
        }
      }
      const hold = (reason: ReviewItem["reason"]) =>
        held.push({ reason, snapshot_id: snapshotId, payload: program });
      if (!context.colleges.some((c) => c.id === program.college_id)) hold("unknown_college");
      else if (program.cohort < year || program.cohort > year + 2) hold("implausible_cohort");
      else if (
        program.program_id !== undefined &&
        !context.programs.some((p) => p.id === program.program_id)
      ) {
        hold("unknown_program");
      } else {
        held.push(
          ...(await mergeProgram(
            trx,
            snapshotId,
            snapshot.published_on,
            docs,
            context.programs,
            program,
          )),
        );
      }
    }
    await holdForReview(trx, held);
    await trx
      .updateTable("snapshots")
      .set({ extracted_at: new Date() })
      .where("id", "=", snapshotId)
      .execute();
    await recordUsage(
      trx,
      "extraction",
      { source_id: snapshot.source_id, snapshot_id: snapshotId },
      usage,
    );
  });
}

const collegeAndCohort = (p: { college_id: number; cohort: number }) =>
  `${p.college_id} ${p.cohort}`;

// A notice that changed is about the programs its versions are (design §8.4): a program extraction
// gave no number for goes to the one of its college and cohort among them that it can't be another
// batch of, where only one is left and only one asks for it. The models may tell its kind otherwise
// this time, or fail to know it.
async function resumePrograms(
  trx: Transaction<DB>,
  noticeId: number,
  candidates: { id: number; college_id: number; cohort: number; apply: ApplyValue | null }[],
  programs: ExtractedProgram[],
) {
  const versions = await trx
    .selectFrom("program_versions as v")
    .innerJoin("snapshots as s", "s.id", "v.snapshot_id")
    .select("v.program_id")
    .where("s.notice_id", "=", noticeId)
    .execute();
  const about = new Set(versions.map((v) => v.program_id));
  const taken = new Set(programs.map((p) => p.program_id));
  const left = Map.groupBy(
    candidates.filter((p) => about.has(p.id) && !taken.has(p.id)),
    collegeAndCohort,
  );
  const asking = Map.groupBy(
    programs.filter((p) => p.program_id === undefined),
    collegeAndCohort,
  );
  return programs.map((program) => {
    const to = left.get(collegeAndCohort(program))?.filter((p) => !anotherBatch(program, p.apply));
    return program.program_id === undefined &&
      to?.length === 1 &&
      asking.get(collegeAndCohort(program))?.length === 1
      ? { ...program, program_id: to[0].id }
      : program;
  });
}

// The parts a version is to write of windows that would then start after they end (design §8.3),
// the ends it isn't to write taken as they stand.
function reversedParts(
  fields: ExtractedProgram["fields"],
  written: Set<string>,
  ends: Map<string, TimeValue>,
) {
  const end = (field: "apply" | "event", part: "start" | "end") =>
    written.has(`${field}:${part}`) ? fields[field]?.value[part] : ends.get(`${field}:${part}`);
  const reversed = [
    ...(["apply", "event"] as const).flatMap((field) =>
      inOrder({ start: end(field, "start"), end: end(field, "end") })
        ? []
        : [`${field}:start`, `${field}:end`],
    ),
    ...(fields.dates?.value ?? []).flatMap((date) =>
      inOrder(date) ? [] : [`dates:${date.label}`],
    ),
  ];
  return new Set(reversed.filter((key) => written.has(key)));
}

// Calls that surely take applications at different times are batches of their own (design §8.2).
function anotherBatch(program: ExtractedProgram, other: ApplyValue | null) {
  const apply = program.fields.apply?.value;
  return (
    program.role === "call" &&
    (closedBy(other?.end, apply?.start) || closedBy(apply?.end, other?.start))
  );
}

// Whether applications surely stop by the time others open: an end stated to a third of a month or
// a month, or as 「前后」, may run later; a start with 「前」 or 「前后」 may come earlier.
function closedBy(end: TimeValue | undefined, start: TimeValue | undefined) {
  return (
    end !== undefined &&
    start !== undefined &&
    "date" in end &&
    !("mark" in end && end.mark === "about") &&
    !("mark" in start && start.mark !== undefined) &&
    deadlineOf(end) <= startOf(start)
  );
}

export async function docsOf(trx: Transaction<DB>, snapshotId: number): Promise<Docs> {
  const { text } = await trx
    .selectFrom("snapshots")
    .select("text")
    .where("id", "=", snapshotId)
    .executeTakeFirstOrThrow();
  const attachments = await trx
    .selectFrom("attachments")
    .select([
      "text",
      "read_from_pictures",
      sql<AttachmentFailureKind | null>`failure`.as("failure"),
    ])
    .where("snapshot_id", "=", snapshotId)
    .orderBy("position")
    .execute();
  return { body: text, attachments };
}

export async function mergeProgram(
  trx: Transaction<DB>,
  snapshotId: number,
  publishedOn: string | null,
  docs: Docs,
  candidates: { college_id: number; cohort: number; kind: Kind }[],
  program: ExtractedProgram,
  // What people decided about the fields, by key, where this version was held before: a merged
  // duplicate's (design §12.2).
  decided: ReadonlyMap<string, "accepted" | "rejected"> = new Map(),
) {
  const held: ReviewItem[] = [];
  let programId = program.program_id;
  if (programId === undefined) {
    programId = await createProgram(trx, program);
    // A second batch is a program of its own (design §8.2), but so is a program the model
    // failed to recognise; a person tells them apart when the models don't agree.
    if (
      !program.checked?.includes("new") &&
      candidates.some(
        (c) =>
          c.college_id === program.college_id &&
          c.cohort === program.cohort &&
          c.kind === program.kind,
      )
    ) {
      held.push({
        reason: "possible_duplicate",
        snapshot_id: snapshotId,
        program_id: programId,
        payload: program,
      });
    }
  }
  // One version at a time per program, so their numbers don't collide. The program may have been
  // merged into another on the review page since the candidates were read.
  const live = await trx
    .selectFrom("programs")
    .select("id")
    .where("id", "=", programId)
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (!live) {
    held.push({ reason: "unknown_program", snapshot_id: snapshotId, payload: program });
    return held;
  }
  if (program.role === "call") await nameAfterCall(trx, programId, program.name);
  const { number } = await trx
    .selectFrom("program_versions")
    .select(sql<number>`coalesce(max(number), 0) + 1`.as("number"))
    .where("program_id", "=", programId)
    .executeTakeFirstOrThrow();
  const version = await trx
    .insertInto("program_versions")
    .values({
      program_id: programId,
      snapshot_id: snapshotId,
      number,
      role: program.role,
      fields: JSON.stringify(program.fields),
      changes: [],
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  const end = program.fields.apply?.value.end;
  const implausible =
    end !== undefined && publishedOn !== null && deadlineOf(end) <= startOf({ date: publishedOn });
  const sources = await fieldSources(trx, programId);
  const rows = toStoredFields(program.fields).filter(
    (row) =>
      takes(program.role, publishedOn, row, sources.get(row.key)) &&
      decided.get(row.key) !== "rejected",
  );
  const reasons = rows.map((row) =>
    decided.get(row.key) === "accepted"
      ? null
      : !evidenceFound(docs, row.evidence)
        ? "evidence_not_found"
        : !row.checked && fromPictures(docs, row.evidence)
          ? "evidence_in_picture"
          : !row.checked && row.confidence < CONFIDENT
            ? "low_confidence"
            : row.key.startsWith("apply:") && implausible
              ? "implausible"
              : null,
  );
  // The windows as they would be: what goes on the table with what stays, a person's value too
  // (applyStored). An earlier yes, about a duplicate since merged in, is no yes to a window it
  // now reverses.
  const written = rows.filter((row, i) => reasons[i] === null && !sources.get(row.key)?.edit_id);
  const reversed = reversedParts(
    program.fields,
    new Set(written.map((row) => row.key)),
    await storedEnds(trx, programId),
  );
  const accepted = [];
  for (const [i, row] of rows.entries()) {
    const reason = reasons[i] ?? (reversed.has(row.key) ? "implausible" : null);
    if (reason === null) accepted.push(row);
    else held.push(fieldItem(reason, snapshotId, programId, version.id, row));
  }
  const { changed, conflicts } = await applyStored(trx, programId, version.id, accepted);
  for (const row of conflicts) {
    held.push(fieldItem("conflicts_edit", snapshotId, programId, version.id, row));
  }
  await trx
    .updateTable("program_versions")
    .set({ changes: changed })
    .where("id", "=", version.id)
    .execute();

  const unresolved = program.unresolved_dates?.filter(
    (date) => program.role !== "result" || !date.field.startsWith("apply."),
  );
  if (unresolved?.length) {
    held.push({
      reason: "unparsed_date",
      snapshot_id: snapshotId,
      program_id: programId,
      version_id: version.id,
      payload: { ...program, unresolved_dates: unresolved },
    });
  }
  // A deadline held for review waits there already, and a rolling call has none to give.
  const apply = program.fields.apply?.value;
  if (
    program.role === "call" &&
    apply?.end === undefined &&
    !apply?.rolling &&
    !program.unresolved_dates?.some((d) => d.field === "apply.end")
  ) {
    const { apply_deadline } = await trx
      .selectFrom("programs")
      .select("apply_deadline")
      .where("id", "=", programId)
      .executeTakeFirstOrThrow();
    const asked = await trx
      .selectFrom("review_items")
      .select("id")
      .where("program_id", "=", programId)
      .where("reason", "=", "no_deadline")
      .where("status", "=", "pending")
      .executeTakeFirst();
    if (apply_deadline === null && !asked && !program.checked?.includes("no_deadline")) {
      held.push({
        reason: "no_deadline",
        snapshot_id: snapshotId,
        program_id: programId,
        version_id: version.id,
        payload: program,
      });
    }
  }
  return held;
}

// A program's fields, each with the day the notice it has its value from came out; null for one a
// person set.
export async function fieldSources(trx: Transaction<DB>, programId: number) {
  const rows = await trx
    .selectFrom("program_fields as f")
    .leftJoin("program_versions as v", "v.id", "f.version_id")
    .leftJoin("snapshots as s", "s.id", "v.snapshot_id")
    .leftJoin("notices as n", "n.id", "s.notice_id")
    .select(["f.key", sql<Json>`f.value`.as("value"), "f.edit_id", "n.published_on"])
    .where("f.program_id", "=", programId)
    .execute();
  return new Map(rows.map(({ key, ...source }) => [key, source]));
}

type Source = { value: Json; published_on: string | null };

// A notice that came out before the one a field has its value from is out of date for it,
// whatever order they are read in (design §8.4).
export function outdated(publishedOn: string | null, source: Source) {
  return publishedOn !== null && source.published_on !== null && publishedOn < source.published_on;
}

// Whether a version's field is one to put on the table or hold for review (design §8.4). A list
// tells what follows the selection, such as the deadline to confirm a place: it only adds what the
// program lacks, and never when or where to apply. A day without its time, where the field has a
// time of that day, says nothing new: taking it would move a 12:00 deadline to the end of the day.
function takes(
  role: Role,
  publishedOn: string | null,
  { key, value }: StoredField,
  source: Source | undefined,
) {
  // The apply parts, and apply_url.
  if (role === "result") return !source && !key.startsWith("apply");
  if (!source) return true;
  if (outdated(publishedOn, source)) return false;
  return !(
    isObject(value) &&
    isObject(source.value) &&
    value.date !== undefined &&
    value.date === source.value.date &&
    value.time === undefined &&
    value.mark === undefined &&
    source.value.time !== undefined
  );
}

function isObject(value: Json): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fieldItem(
  reason: ReviewItem["reason"],
  snapshotId: number,
  programId: number,
  versionId: number,
  { key, ...entry }: StoredField,
): ReviewItem {
  return {
    reason,
    snapshot_id: snapshotId,
    program_id: programId,
    version_id: versionId,
    key,
    payload: entry,
  };
}
