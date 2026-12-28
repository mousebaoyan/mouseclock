import { sql, type Insertable, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { announceNews } from "../reminders/follows.ts";
import type {
  Failure,
  ListedItem,
  AttachmentFailure,
  AttachmentInfo,
  NoticeFailure,
  Usage,
} from "./schemas.ts";
import { finishProbe, leaseProbes } from "./probes.ts";
import { finishSourceCrawl, leaseSources } from "./sources.ts";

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

function otherScheme(url: string) {
  return url.replace(/^https?:/, (scheme) => (scheme === "http:" ? "https:" : "http:"));
}

// When the latest round began: a source or notice not done since is due.
export function roundStart(now: Date) {
  const start = new Date(now);
  start.setUTCHours(ROUND_HOUR_UTC, 0, 0, 0);
  if (start > now) start.setUTCDate(start.getUTCDate() - 1);
  return start;
}

export async function takeWork(tokenId: number, now: Date) {
  const leaseEnd = new Date(now.getTime() + LEASE_MS);
  return db.transaction().execute(async (trx) => {
    await markSeen(trx, tokenId, now);
    const sources = await leaseSources(trx, now, roundStart(now), leaseEnd, MAX_SOURCES);
    const probes = await leaseProbes(trx, now, leaseEnd, MAX_PROBES);

    return { sources, probes };
  });
}

// The crawler asking for work shows that it runs (design §7.5).
export async function markSeen(trx: Transaction<DB>, tokenId: number, now: Date) {
  await trx
    .updateTable("crawler_tokens")
    .set({ last_seen_at: now })
    .where("id", "=", tokenId)
    .execute();
}

async function assertSource(trx: Transaction<DB>, sourceId: number) {
  const source = await trx
    .selectFrom("sources")
    .select("id")
    .where("id", "=", sourceId)
    .executeTakeFirst();
  if (!source) throw new AppError(404, "not_found", "来源不存在");
}

export async function recordUsage(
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

// Saves what the list showed and returns the source's notices that still need work: new ones,
// and those renamed after screening kept them out, to screen; screened-in ones not fetched yet;
// and those of programs still open, not fetched in this round yet (design §7.4).
export async function recordListing(sourceId: number, items: ListedItem[]) {
  const now = new Date();
  return db.transaction().execute(async (trx) => {
    await assertSource(trx, sourceId);
    if (items.length > 0) {
      // Some sites answer over http and https alike, now and then redirecting one to the other:
      // the page is the notice already seen at the other address, or listed so earlier on
      // (design §7.4).
      const seen = new Set(
        (
          await trx
            .selectFrom("notices")
            .select("url")
            .where("source_id", "=", sourceId)
            .where(
              "url",
              "in",
              items.flatMap((item) => [item.url, otherScheme(item.url)]),
            )
            .execute()
        ).map((notice) => notice.url),
      );
      const matched = items.map((item) => {
        const url =
          seen.has(item.url) || !seen.has(otherScheme(item.url)) ? item.url : otherScheme(item.url);
        seen.add(url);
        return { ...item, url };
      });
      // Screening reads the title, so one it kept out is screened again on the new title; one it
      // let in has already gone on to be fetched.
      const listed = matched.map((item) => sql`(${item.url}, ${item.title})`);
      await sql`
        UPDATE notices SET title = v.title,
          screening_score = CASE WHEN screened_in THEN screening_score END,
          screened_in = CASE WHEN screened_in THEN true END
        FROM (VALUES ${sql.join(listed)}) AS v (url, title)
        WHERE notices.source_id = ${sourceId} AND notices.url = v.url AND notices.title <> v.title
      `.execute(trx);
      await trx
        .insertInto("notices")
        .values(
          matched.map((item) => ({
            source_id: sourceId,
            url: item.url,
            title: item.title,
            published_on: item.published_on ?? null,
          })),
        )
        .onConflict((oc) => oc.columns(["source_id", "url"]).doNothing())
        .execute();
    }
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
            eb.not(
              eb.exists(
                eb.selectFrom("snapshots as s").select("s.id").whereRef("s.notice_id", "=", "n.id"),
              ),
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

// A text without the spaces and line breaks that move when the library reading it is updated. Those
// between digits stay, as 6-11 7:00 isn't 6-1 17:00, and so do the tabs between a table's cells.
function wordsOf(text: string) {
  return text.replace(/[^\S\t]+/g, " ").replace(/(?<!\d) | (?!\d)/g, "");
}

// A new snapshot, waiting for extraction, only when the words changed, the attachments' included
// (design §7.4).
export async function recordSnapshot(
  noticeId: number,
  submission: {
    fetched_at: Date;
    html: string;
    text: string;
    attachments: AttachmentInfo[];
    usage: Usage[];
  },
) {
  const now = new Date();
  return db.transaction().execute(async (trx) => {
    // Not FOR UPDATE: an extraction finishing holds the snapshot this then waits for, and to tell of
    // the notice's news needs to refer to the notice.
    const notice = await trx
      .selectFrom("notices")
      .select(["id", "source_id"])
      .where("id", "=", noticeId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!notice) throw new AppError(404, "not_found", "通知不存在");

    const latest = await trx
      .selectFrom("snapshots")
      .select(["id", "text"])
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
    // its own; words read from pictures make their evidence wait for review. A file read before
    // that won't download this time is the site's passing trouble, a timeout or an HTTP 502: the
    // words read stand (design §7.4, §8.3).
    const unchanged =
      latest !== undefined &&
      wordsOf(latest.text) === wordsOf(submission.text) &&
      latestAttachments?.length === attachments.length &&
      latestAttachments.every((a, i) => {
        const b = attachments[i];
        return (
          (a.url === b.url || a.url === otherScheme(b.url)) &&
          ((a.failure === null && b.failure === "download_failed") ||
            (wordsOf(a.text) === wordsOf(b.text) &&
              a.read_from_pictures === b.read_from_pictures &&
              a.failure === b.failure))
        );
      });

    const id = unchanged ? latest.id : await addSnapshot(trx, noticeId, submission, attachments);
    await recordUsage(
      trx,
      "extraction",
      { source_id: notice.source_id, snapshot_id: id },
      submission.usage,
    );
    await trx
      .updateTable("notices")
      .set({ checked_at: now, removed_at: null })
      .where("id", "=", noticeId)
      .execute();

    const missing = await trx
      .selectFrom("attachments as a")
      .innerJoin("snapshots as s", "s.id", "a.snapshot_id")
      .select("a.position")
      .where("a.snapshot_id", "=", id)
      .where("a.data", "is", null)
      // Extraction finding no program in the snapshot took its files away (design §7.4).
      .where((eb) =>
        eb.or([
          eb("s.queued_at", "is not", null),
          eb.exists(
            eb
              .selectFrom("program_versions as v")
              .select("v.id")
              .whereRef("v.snapshot_id", "=", "s.id"),
          ),
          eb.exists(
            eb
              .selectFrom("review_items as r")
              .select("r.id")
              .whereRef("r.snapshot_id", "=", "s.id"),
          ),
        ]),
      )
      .orderBy("a.position")
      .execute();
    return { snapshot_id: id, missing_files: missing.map((a) => a.position) };
  });
}

// Extraction reads the page as it is now: an earlier snapshot still waiting for it leaves.
async function addSnapshot(
  trx: Transaction<DB>,
  noticeId: number,
  { fetched_at, html, text }: { fetched_at: Date; html: string; text: string },
  attachments: Omit<Insertable<DB["attachments"]>, "snapshot_id" | "position">[],
) {
  await trx
    .updateTable("snapshots")
    .set({ queued_at: null })
    .where("notice_id", "=", noticeId)
    .where("queued_at", "is not", null)
    .execute();
  const { id } = await trx
    .insertInto("snapshots")
    .values({ notice_id: noticeId, fetched_at, html, text, queued_at: new Date() })
    .returning("id")
    .executeTakeFirstOrThrow();
  if (attachments.length > 0) {
    await trx
      .insertInto("attachments")
      .values(attachments.map((a, position) => ({ snapshot_id: id, position, ...a })))
      .execute();
  }
  return id;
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
  notice_failures: NoticeFailure[];
  attachment_failures: AttachmentFailure[];
  attachment_failure_count: number;
  usage: (Usage & { purpose: "screening" | "extraction" })[];
}) {
  const { usage, ...rest } = run;
  await db.transaction().execute(async (trx) => {
    await assertSource(trx, run.source_id);
    // Sent again after a lost response, the same round is the same row, and has counted.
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
    if (!inserted) return;
    if (usage.length > 0) {
      await trx
        .insertInto("model_calls")
        .values(usage.map((u) => ({ ...u, source_id: run.source_id })))
        .execute();
    }
    if (run.failure === undefined) {
      await trx
        .updateTable("notices")
        .set({ run_id: inserted.id })
        .where("source_id", "=", run.source_id)
        .where("run_id", "is", null)
        .execute();
    }
    await finishSourceCrawl(trx, run.source_id, run.finished_at, run.failure === undefined);
    await announceRound(trx, run.source_id, new Date());
  });
}

// Snapshots `s` waiting for extraction: one that failed waits for the next round, unless it was put
// back in the queue since.
export function awaitsExtraction(now: Date) {
  return sql<boolean>`s.queued_at IS NOT NULL AND NOT EXISTS (
    SELECT FROM extractions e
    WHERE e.snapshot_id = s.id AND e.error IS NOT NULL
      AND e.started_at >= greatest(s.queued_at, ${roundStart(now)})
  )`;
}

// Followers hear of what a source's round brought at once, when the round is over and everything
// it brought is extracted (design §11.4). The source is locked first, so that of the round's end
// and the last extraction, whichever comes later sees the other done. A lease that ran out is no
// end: the round goes on, or the next one takes its place.
export async function announceRound(trx: Transaction<DB>, sourceId: number, now: Date) {
  const { leased_until } = await trx
    .selectFrom("sources")
    .select("leased_until")
    .where("id", "=", sourceId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  if (leased_until !== null) return;
  const waiting = await trx
    .selectFrom("snapshots as s")
    .innerJoin("notices as n", "n.id", "s.notice_id")
    .select("s.id")
    .where("n.source_id", "=", sourceId)
    .where(awaitsExtraction(now))
    .limit(1)
    .executeTakeFirst();
  if (!waiting) await announceNews(trx, { source_id: sourceId });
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
