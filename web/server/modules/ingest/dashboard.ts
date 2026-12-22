import { sql, type RawBuilder } from "kysely";
import { db, pageOf } from "../../platform/db.ts";
import { unix } from "../../platform/http.ts";
import { beijingDay } from "../programs/time.ts";
import type { Failure } from "../sources/schemas.ts";
import { sourceNamed } from "../sources/service.ts";
import type { AttachmentFailure, CrawlSort, CrawlStatus, NoticeFailure } from "./schemas.ts";
import { awaitsExtraction, BUSY_MONTHS, type Purpose } from "./service.ts";

// The crawl dashboard (design §7.5): how each source's rounds went on a day, Beijing time, and the
// extraction of what they brought.

const DAY_MS = 24 * 3600_000;
// A site that keeps failing, or that gives nothing new for this long in the busy months, has
// likely changed and needs its config looked at (design §7.5).
const FAILING_ROUNDS = 2;
const STALE_MS = 30 * DAY_MS;
// A source's first round can find hundreds of notices, and one can report thousands of notices or
// attachments it couldn't fetch, mostly for one reason; the first few of each show it.
const SHOWN = 20;
const firstFailures = (column: "notice_failures" | "attachment_failures") =>
  sql`jsonb_path_query_array(${sql.ref(column)}, ${`$[0 to ${SHOWN - 1}]`}::jsonpath)`;
// The programs notice `n` is about, as a row.
const programsAbout = sql`
  select coalesce(
    jsonb_agg(distinct jsonb_build_object('id', p.id, 'name', p.name)), '[]'
  ) as programs
  from snapshots s
  join program_versions v on v.snapshot_id = s.id
  join programs p on p.id = v.program_id
  where s.notice_id = n.id and p.deleted_at is null
`;
// The notices a round found, and those of them programs came from.
const newCount = sql<number>`(select count(*) from notices n where n.run_id = crawl_runs.id)`;
const usefulCount = sql<number>`(
  select count(*) from notices n cross join lateral (${programsAbout}) as about
  where n.run_id = crawl_runs.id and about.programs <> '[]'
)`;

export async function crawlDay(query: {
  date?: string;
  source_id?: number;
  q: string;
  status?: CrawlStatus;
  sort?: CrawlSort;
  page: number;
  per_page: number;
}) {
  const now = new Date();
  const date = query.date ?? beijingDay(now);
  const start = new Date(`${date}T00:00:00+08:00`);
  const end = new Date(start.getTime() + DAY_MS);

  // The latest rounds up to the day's end all failed to read the list.
  const failing = sql<boolean>`(
    select count(*) filter (where failure is not null) = ${FAILING_ROUNDS}
    from (
      select failure from crawl_runs
      where source_id = sources.id and started_at < ${end}
      order by started_at desc
      limit ${FAILING_ROUNDS}
    ) as latest
  )`;
  const stale = BUSY_MONTHS.has(Number(date.slice(5, 7)))
    ? sql<boolean>`not exists (
        select from notices
        where source_id = sources.id
          and first_seen_at >= ${new Date(end.getTime() - STALE_MS)}
          and first_seen_at < ${end}
      )`
    : sql<boolean>`false`;
  const roundThatDay = (what: RawBuilder<boolean>) => sql<boolean>`exists (
    select from crawl_runs
    where source_id = sources.id and started_at >= ${start} and started_at < ${end} and ${what}
  )`;
  // How the last extraction that day of each snapshot failed, for those it did for.
  const failedExtractions = sql`
    select * from (
      select distinct on (e.snapshot_id)
        e.snapshot_id, n.source_id, n.title, e.error
      from extractions e
      join snapshots s on s.id = e.snapshot_id
      join notices n on n.id = s.notice_id
      where e.started_at >= ${start} and e.started_at < ${end} and e.finished_at is not null
      order by e.snapshot_id, e.started_at desc
    ) as last
    where error is not null
  `;
  const flags = {
    failing,
    stale,
    failed: sql<boolean>`(${roundThatDay(
      sql`(failure is not null or jsonb_array_length(notice_failures) > 0 or attachment_failure_count > 0)`,
    )} or sources.id in (select source_id from (${failedExtractions}) as failed))`,
    new: roundThatDay(sql`${newCount} > 0`),
  };
  const sortBy = {
    new: sql`(
      select sum(${newCount}) from crawl_runs
      where source_id = sources.id and started_at >= ${start} and started_at < ${end}
    )`,
    usage: sql`(
      select coalesce(sum(input_tokens + output_tokens), 0) from model_calls
      where source_id = sources.id and created_at >= ${start} and created_at < ${end}
    )`,
  };

  let crawled = db
    .selectFrom("sources")
    .innerJoin("colleges", "colleges.id", "sources.college_id")
    .innerJoin("schools", "schools.id", "colleges.school_id")
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("crawl_runs")
          .select("crawl_runs.id")
          .whereRef("crawl_runs.source_id", "=", "sources.id")
          .where("crawl_runs.started_at", ">=", start)
          .where("crawl_runs.started_at", "<", end),
      ),
    );
  if (query.source_id !== undefined) crawled = crawled.where("sources.id", "=", query.source_id);
  if (query.q) crawled = crawled.where(sourceNamed(query.q));
  let listed = crawled.select([
    "sources.id",
    "sources.url",
    "sources.section",
    "colleges.name as college",
    "schools.name as school",
    failing.as("failing"),
    stale.as("stale"),
  ]);
  if (query.status) listed = listed.where(flags[query.status]);
  if (query.sort) listed = listed.orderBy(sortBy[query.sort], "desc");

  const [page, counts, usage, crawler, queue] = await Promise.all([
    pageOf(listed.orderBy("failing", "desc").orderBy("stale", "desc").orderBy("sources.id"), query),
    db
      .selectFrom(
        crawled
          .select([
            failing.as("failing"),
            stale.as("stale"),
            flags.failed.as("failed"),
            flags.new.as("new"),
          ])
          .as("flagged"),
      )
      .select([
        sql<number>`count(*)`.as("crawled"),
        sql<number>`count(*) filter (where failing)`.as("failing"),
        sql<number>`count(*) filter (where stale)`.as("stale"),
        sql<number>`count(*) filter (where failed)`.as("failed"),
        sql<number>`count(*) filter (where new)`.as("new"),
      ])
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("model_calls")
      .select([
        sql<Purpose>`purpose`.as("purpose"),
        "model",
        (eb) => eb.fn.countAll<number>().as("calls"),
        sql<number>`sum(input_tokens)`.as("input_tokens"),
        sql<number>`sum(output_tokens)`.as("output_tokens"),
      ])
      .where("created_at", ">=", start)
      .where("created_at", "<", end)
      .groupBy(["purpose", "model"])
      .orderBy("purpose")
      .orderBy("model")
      .execute(),
    db
      .selectFrom("crawler_tokens")
      .select((eb) => eb.fn.max("last_seen_at").as("seen_at"))
      .where("revoked_at", "is", null)
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("snapshots as s")
      .select((eb) => eb.fn.countAll<number>().as("waiting"))
      .where(awaitsExtraction(now))
      .executeTakeFirstOrThrow(),
  ]);

  const ids = page.items.map((source) => source.id);
  const [runs, sourceUsage, unextracted] = await Promise.all([
    db
      .selectFrom("crawl_runs")
      .select([
        "id",
        "source_id",
        "started_at",
        "finished_at",
        sql<Failure | null>`failure`.as("failure"),
        "detail",
        "listed",
        newCount.as("new_count"),
        usefulCount.as("useful_count"),
        firstFailures("notice_failures").$castTo<NoticeFailure[]>().as("notice_failures"),
        sql<number>`jsonb_array_length(notice_failures)`.as("notice_failure_count"),
        firstFailures("attachment_failures")
          .$castTo<AttachmentFailure[]>()
          .as("attachment_failures"),
        "attachment_failure_count",
      ])
      .where(sql<boolean>`source_id = any(${ids})`)
      .where("started_at", ">=", start)
      .where("started_at", "<", end)
      .orderBy("started_at")
      .execute(),
    db
      .selectFrom("model_calls")
      .select([
        "source_id",
        sql<number>`sum(input_tokens)`.as("input_tokens"),
        sql<number>`sum(output_tokens)`.as("output_tokens"),
      ])
      .where(sql<boolean>`source_id = any(${ids})`)
      .where("created_at", ">=", start)
      .where("created_at", "<", end)
      .groupBy("source_id")
      .execute(),
    sql<{
      snapshot_id: number;
      source_id: number;
      title: string;
      error: string;
    }>`${failedExtractions} and source_id = any(${ids}) order by snapshot_id`
      .execute(db)
      .then((result) => result.rows),
  ]);

  const runIds = runs.map((run) => run.id);
  const [found, titles] = await Promise.all([
    // The ones with programs first.
    sql<{
      run_id: number;
      title: string;
      url: string;
      waiting: boolean;
      programs: { id: number; name: string }[];
    }>`
      select run.id as run_id, seen.*
      from unnest(${runIds}::integer[]) as run (id)
      cross join lateral (
        select n.title, n.url, exists (
          select from snapshots s where s.notice_id = n.id and ${awaitsExtraction(now)}
        ) as waiting, about.programs
        from notices n
        cross join lateral (${programsAbout}) as about
        where n.run_id = run.id
        order by about.programs = '[]', n.published_on desc nulls last, n.id
        limit ${SHOWN}
      ) as seen
    `
      .execute(db)
      .then((result) => result.rows),
    // The failures name their notices by address; their titles read better.
    db
      .selectFrom("notices")
      .select(["source_id", "url", "title"])
      .where(sql<boolean>`source_id = any(${ids})`)
      .where(
        sql<boolean>`url = any(${[
          ...new Set(
            runs.flatMap((run) => [
              ...run.notice_failures.map((failure) => failure.url),
              ...run.attachment_failures.map((failure) => failure.notice_url),
            ]),
          ),
        ]})`,
      )
      .execute(),
  ]);
  const titleOf = (sourceId: number, url: string) =>
    titles.find((notice) => notice.source_id === sourceId && notice.url === url)?.title ?? null;

  const used = (id: number) => sourceUsage.find((row) => row.source_id === id);
  return {
    date,
    crawler_seen_at: crawler.seen_at ? unix(crawler.seen_at) : null,
    waiting: queue.waiting,
    usage,
    ...counts,
    ...page,
    items: page.items.map((source) => ({
      ...source,
      ...extractionFailures(unextracted.filter((failure) => failure.source_id === source.id)),
      runs: runs
        .filter((run) => run.source_id === source.id)
        .map(({ started_at, finished_at, ...run }) => ({
          ...run,
          started_at: unix(started_at),
          finished_at: unix(finished_at),
          new_notices: found
            .filter((notice) => notice.run_id === run.id)
            .map(({ title, url, waiting, programs }) => ({ title, url, waiting, programs })),
          notice_failures: run.notice_failures.map((failure) => ({
            ...failure,
            title: titleOf(source.id, failure.url),
          })),
          attachment_failures: run.attachment_failures.map((failure) => ({
            ...failure,
            notice_title: titleOf(source.id, failure.notice_url),
          })),
        })),
      usage: {
        input_tokens: used(source.id)?.input_tokens ?? 0,
        output_tokens: used(source.id)?.output_tokens ?? 0,
      },
    })),
  };
}

function extractionFailures(failures: { snapshot_id: number; title: string; error: string }[]) {
  return {
    extraction_failure_count: failures.length,
    extraction_failures: failures
      .slice(0, SHOWN)
      .map(({ snapshot_id, title, error }) => ({ snapshot_id, title, error })),
  };
}
