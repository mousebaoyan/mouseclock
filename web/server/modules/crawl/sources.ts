import { sql, type Transaction } from "kysely";
import type { z } from "zod";
import type { DB } from "../../../db/types.ts";
import type { Actor } from "../../platform/access.ts";
import { recordAudit } from "../../platform/audit.ts";
import { db, explainConflict, jsonb, pageOf } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { unix } from "../../platform/http.ts";
import { includeCollege } from "../inclusion/requests.ts";
import { schoolNamed } from "../schools/service.ts";
import type { Failure, SourceInput, SourcePatch, SourceQuery } from "./schemas.ts";

// The list pages notices are read from (design §7): what admins set of them, and when each is
// crawled.

// Two admins may add the same address at once.
async function write<T>(operation: (trx: Transaction<DB>) => Promise<T>) {
  try {
    return await db.transaction().execute(operation);
  } catch (error) {
    throw explainConflict(error, {
      sources_url_key: [409, "duplicate", "该来源网址已存在"],
      sources_college_id_fkey: [404, "not_found", "所属学院不存在"],
    });
  }
}

export async function listSources({
  q,
  college_id,
  availability,
  ...paging
}: z.infer<typeof SourceQuery>) {
  let query = db
    .selectFrom("sources")
    .innerJoin("colleges", "colleges.id", "sources.college_id")
    .innerJoin("schools", "schools.id", "colleges.school_id")
    .select([
      "sources.id",
      "college_id",
      "schools.name as school_name",
      "colleges.name as college_name",
      "url",
      "section",
      "browser",
      "keep_all",
      "unavailable_reason",
      "crawled_at",
    ]);
  if (college_id !== undefined) query = query.where("college_id", "=", college_id);
  if (availability)
    query = query.where("unavailable_reason", availability === "available" ? "is" : "is not", null);
  if (q) query = query.where(sourceNamed(q));
  return pageOf(query.orderBy("sources.id"), paging);
}

// Whether the source's address, section, college or school has `q` in it, from a query on
// `sources` joined to its college and school.
export function sourceNamed(q: string) {
  const pattern = `%${q}%`;
  return sql<boolean>`(sources.url ILIKE ${pattern} OR sources.section ILIKE ${pattern} OR colleges.name ILIKE ${pattern} OR ${schoolNamed(q)})`;
}

// Each source's latest round, for the sources page (design §7.5).
export async function latestRuns(sourceIds: number[]) {
  if (sourceIds.length === 0) return [];
  const rows = await db
    .selectFrom("crawl_runs")
    .select([
      "id",
      "source_id",
      "started_at",
      "finished_at",
      sql<Failure | null>`failure`.as("failure"),
      "detail",
      "listed",
      "attachment_failure_count",
    ])
    .select(sql<number>`jsonb_array_length(notice_failures)`.as("notice_failure_count"))
    .where("source_id", "in", sourceIds)
    .distinctOn("source_id")
    .orderBy("source_id")
    .orderBy("finished_at", "desc")
    .orderBy("id", "desc")
    .execute();
  return rows.map(({ started_at, finished_at, ...run }) => ({
    ...run,
    started_at: unix(started_at),
    finished_at: unix(finished_at),
  }));
}

export async function getSource(id: number) {
  const row = await db
    .selectFrom("sources")
    .innerJoin("colleges", "colleges.id", "sources.college_id")
    .innerJoin("schools", "schools.id", "colleges.school_id")
    .select([
      "sources.id",
      "college_id",
      "schools.name as school_name",
      "colleges.name as college_name",
      "url",
      "section",
      "browser",
      "keep_all",
      "unavailable_reason",
      "crawled_at",
    ])
    .select(sql<Record<string, unknown> | null>`config`.as("config"))
    .where("sources.id", "=", id)
    .executeTakeFirst();
  if (!row) throw new AppError(404, "not_found", "来源不存在");
  return row;
}

export async function createSource(actor: Actor, values: z.infer<typeof SourceInput>) {
  return write(async (trx) => {
    const row = await trx
      .insertInto("sources")
      .values({ ...values, config: jsonb(values.config) })
      .returning([
        "id",
        "college_id",
        "url",
        "section",
        "browser",
        "keep_all",
        "config",
        "unavailable_reason",
      ])
      .executeTakeFirstOrThrow();
    await recordAudit(trx, {
      user_id: actor.user_id,
      action: "create",
      target_type: "source",
      target_id: row.id,
      detail: { via: actor.via, before: null, after: row },
    });
    if (row.unavailable_reason === null) await includeCollege(trx, row.college_id);
    return row.id;
  });
}

export async function updateSource(actor: Actor, id: number, values: z.infer<typeof SourcePatch>) {
  return write(async (trx) => {
    const before = await trx
      .selectFrom("sources")
      .select([
        "id",
        "college_id",
        "url",
        "section",
        "browser",
        "keep_all",
        "config",
        "unavailable_reason",
      ])
      .where("id", "=", id)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw new AppError(404, "not_found", "来源不存在");
    const after = await trx
      .updateTable("sources")
      .set({
        ...values,
        config: values.config === undefined ? undefined : jsonb(values.config),
      })
      .where("id", "=", id)
      .returning([
        "id",
        "college_id",
        "url",
        "section",
        "browser",
        "keep_all",
        "config",
        "unavailable_reason",
      ])
      .executeTakeFirstOrThrow();
    await recordAudit(trx, {
      user_id: actor.user_id,
      action: "update",
      target_type: "source",
      target_id: id,
      detail: { via: actor.via, before, after },
    });
    // A college with a source crawled is included (design §10.1).
    const crawled = after.unavailable_reason === null;
    if (crawled && (after.college_id !== before.college_id || before.unavailable_reason !== null)) {
      await includeCollege(trx, after.college_id);
    }
    return id;
  });
}

export async function leaseSources(
  trx: Transaction<DB>,
  now: Date,
  dueBefore: Date,
  leaseEnd: Date,
  limit: number,
) {
  return trx
    .updateTable("sources")
    .set({ leased_until: leaseEnd })
    .where("id", "in", (qb) =>
      qb
        .selectFrom("sources")
        .select("id")
        .where("unavailable_reason", "is", null)
        .where((eb) => eb.or([eb("leased_until", "is", null), eb("leased_until", "<", now)]))
        .where((eb) => eb.or([eb("crawled_at", "is", null), eb("crawled_at", "<", dueBefore)]))
        .orderBy("crawled_at", (ob) => ob.asc().nullsFirst())
        .limit(limit)
        .forUpdate()
        .skipLocked(),
    )
    .returning(["id", "url", "browser", "keep_all", "backfill"])
    .returning(sql<Record<string, unknown> | null>`config`.as("config"))
    .execute();
}

export async function finishSourceCrawl(
  trx: Transaction<DB>,
  id: number,
  finishedAt: Date,
  listed: boolean,
) {
  await trx
    .updateTable("sources")
    .set({ crawled_at: finishedAt, leased_until: null, ...(listed ? { backfill: false } : {}) })
    .where("id", "=", id)
    .execute();
}
