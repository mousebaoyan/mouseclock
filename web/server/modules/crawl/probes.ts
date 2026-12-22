import { sql, type Transaction } from "kysely";
import type { z } from "zod";
import type { DB } from "../../../db/types.ts";
import type { Actor } from "../../platform/access.ts";
import { recordAudit } from "../../platform/audit.ts";
import { db, jsonb } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { unix } from "../../platform/http.ts";
import type { Failure, ListedItem, ProbeInput } from "./schemas.ts";

// Trying a list page before it is a source (design §7.2).

// The crawler picks it up the next time it asks for work (leaseProbes) and reports back
// (finishProbe); adopting what it suggests is saving a source with it (design §7.2).
export async function createProbe(actor: Actor, values: z.infer<typeof ProbeInput>) {
  return db.transaction().execute(async (trx) => {
    const { id } = await trx
      .insertInto("source_probes")
      .values({
        ...values,
        config: jsonb(values.config),
        requested_by: actor.user_id,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await recordAudit(trx, {
      user_id: actor.user_id,
      action: "create",
      target_type: "source_probe",
      target_id: id,
      detail: { via: actor.via, ...values },
    });
    return id;
  });
}

export async function getProbe(id: number) {
  const row = await db
    .selectFrom("source_probes")
    .select(["id", "url", "browser", "created_at", "finished_at", "detail"])
    .select([
      sql<Record<string, unknown> | null>`config`.as("config"),
      sql<ListedItem[]>`items`.as("items"),
      sql<Record<string, unknown> | null>`suggested_config`.as("suggested_config"),
      sql<Failure | null>`failure`.as("failure"),
    ])
    .where("id", "=", id)
    .executeTakeFirst();
  if (!row) throw new AppError(404, "not_found", "试抓不存在");
  return {
    ...row,
    created_at: unix(row.created_at),
    finished_at: row.finished_at && unix(row.finished_at),
  };
}

export async function leaseProbes(trx: Transaction<DB>, now: Date, leaseEnd: Date, limit: number) {
  return trx
    .updateTable("source_probes")
    .set({ leased_until: leaseEnd })
    .where("id", "in", (qb) =>
      qb
        .selectFrom("source_probes")
        .select("id")
        .where("finished_at", "is", null)
        .where((eb) => eb.or([eb("leased_until", "is", null), eb("leased_until", "<", now)]))
        .orderBy("id")
        .limit(limit)
        .forUpdate()
        .skipLocked(),
    )
    .returning(["id", "url", "browser"])
    .returning(sql<Record<string, unknown> | null>`config`.as("config"))
    .execute();
}

// False when the probe was already finished: a resend after a lost response changes nothing.
export async function finishProbe(
  trx: Transaction<DB>,
  id: number,
  result: {
    items: ListedItem[];
    suggested_config?: Record<string, unknown>;
    failure?: Failure;
    detail?: string;
  },
) {
  const probe = await trx
    .selectFrom("source_probes")
    .select("finished_at")
    .where("id", "=", id)
    .forUpdate()
    .executeTakeFirst();
  if (!probe) throw new AppError(404, "not_found", "试抓不存在");
  if (probe.finished_at) return false;
  await trx
    .updateTable("source_probes")
    .set({
      finished_at: new Date(),
      leased_until: null,
      items: JSON.stringify(result.items),
      suggested_config: jsonb(result.suggested_config ?? null),
      failure: result.failure ?? null,
      detail: result.detail ?? "",
    })
    .where("id", "=", id)
    .execute();
  return true;
}
