import type { Actor } from "../../platform/access.ts";
import { recordAudit } from "../../platform/audit.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { unix } from "../../platform/http.ts";
import { hashToken, newToken } from "../../platform/tokens.ts";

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
