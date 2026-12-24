import { sql } from "kysely";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { recordAudit } from "../../platform/audit.ts";
import type { AttachmentFailureKind } from "../programs/schemas.ts";
import { addExtraction, extractionContext } from "./extraction.ts";
import type { AttachmentInfo, ExtractedProgram, Usage } from "./schemas.ts";
import { announceRound, awaitsExtraction, markSeen, recordUsage } from "./service.ts";

// Snapshots waiting for extraction, which the crawler takes one by one (design §8.2, api.md §6).

// How long an extraction may take before its snapshot is handed out again.
const LEASE_MS = 3600_000;

// The next snapshot to extract, in the order they came, with what to check it against; null when
// nothing waits. A school's go one after another, so that a notice finds the programs of the ones
// before it. Marking the crawler seen locks its token, which keeps two of its requests from taking
// one each of a school's.
export async function takeExtraction(tokenId: number, now: Date) {
  return db.transaction().execute(async (trx) => {
    await markSeen(trx, tokenId, now);
    const snapshot = await trx
      // Each school's first.
      .with("next", (cte) =>
        cte
          .selectFrom("snapshots as s")
          .innerJoin("notices as n", "n.id", "s.notice_id")
          .innerJoin("sources", "sources.id", "n.source_id")
          .innerJoin("colleges as c", "c.id", "sources.college_id")
          .distinctOn("c.school_id")
          .select(["c.school_id", "s.id", "s.queued_at", "sources.leased_until"])
          .where(awaitsExtraction(now))
          .orderBy("c.school_id")
          .orderBy("s.queued_at")
          .orderBy("s.id"),
      )
      .selectFrom("next")
      .innerJoin("snapshots as s", "s.id", "next.id")
      .innerJoin("notices as n", "n.id", "s.notice_id")
      .select(["s.id", "s.html", "n.title", "n.source_id", "n.published_on"])
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("extractions as going")
              .innerJoin("snapshots as gs", "gs.id", "going.snapshot_id")
              .innerJoin("notices as gn", "gn.id", "gs.notice_id")
              .innerJoin("sources as gsrc", "gsrc.id", "gn.source_id")
              .innerJoin("colleges as gc", "gc.id", "gsrc.college_id")
              .select("going.id")
              .where("going.finished_at", "is", null)
              .where("going.started_at", ">", new Date(now.getTime() - LEASE_MS))
              .whereRef("gc.school_id", "=", "next.school_id"),
          ),
        ),
      )
      // Pictures are read again by a second model; while the round goes on, theirs may still be
      // on their way.
      .where((eb) =>
        eb.or([
          eb("next.leased_until", "is", null),
          eb("next.leased_until", "<", now),
          eb.not(
            eb.exists(
              eb
                .selectFrom("attachments as a")
                .select("a.position")
                .whereRef("a.snapshot_id", "=", "s.id")
                .where("a.read_from_pictures", "=", true)
                .where("a.data", "is", null),
            ),
          ),
        ]),
      )
      .orderBy("next.queued_at")
      .orderBy("next.id")
      .limit(1)
      .executeTakeFirst();
    if (!snapshot) return null;
    const { id } = await trx
      .insertInto("extractions")
      .values({ snapshot_id: snapshot.id, started_at: now })
      .returning("id")
      .executeTakeFirstOrThrow();
    const attachments = await trx
      .selectFrom("attachments")
      .select([
        "name",
        "url",
        "content_type",
        "text",
        "read_from_pictures",
        sql<AttachmentFailureKind | null>`failure`.as("failure"),
        "detail",
      ])
      .where("snapshot_id", "=", snapshot.id)
      .orderBy("position")
      .execute();
    return {
      id,
      snapshot_id: snapshot.id,
      title: snapshot.title,
      html: snapshot.html,
      attachments: attachments.map(
        ({ name, url, content_type, text, read_from_pictures, failure, detail }): AttachmentInfo =>
          failure === null
            ? { name, url, content_type, text, read_from_pictures }
            : { name, url, content_type, failure, detail },
      ),
      context: await extractionContext(trx, snapshot.source_id, snapshot.published_on),
    };
  });
}

// What came of an extraction. Sent again after a lost response, the first one counted. Only its
// cost counts once the snapshot no longer waits, as a later one of its notice came or another
// extraction of it was quicker, or waits again, as an admin asked meanwhile.
export async function finishExtraction(
  id: number,
  {
    usage,
    ...outcome
  }: { usage: Usage[] } & ({ programs: ExtractedProgram[] } | { error: string }),
) {
  const now = new Date();
  await db.transaction().execute(async (trx) => {
    const extraction = await trx
      .selectFrom("extractions as e")
      .innerJoin("snapshots as s", "s.id", "e.snapshot_id")
      .innerJoin("notices as n", "n.id", "s.notice_id")
      .select([
        "e.started_at",
        "e.finished_at",
        "s.id as snapshot_id",
        "s.queued_at",
        "s.notice_id",
        "n.source_id",
        "n.published_on",
      ])
      .where("e.id", "=", id)
      .forUpdate(["e", "s"])
      .executeTakeFirst();
    if (!extraction) throw new AppError(404, "not_found", "未领取过这次抽取");
    if (extraction.finished_at) return;
    const { snapshot_id, source_id, started_at, queued_at } = extraction;

    if ("programs" in outcome && queued_at !== null && queued_at <= started_at) {
      await addExtraction(trx, { ...extraction, id: snapshot_id }, outcome.programs);
      await trx
        .updateTable("snapshots")
        .set({ queued_at: null })
        .where("id", "=", snapshot_id)
        .execute();
    }
    await trx
      .updateTable("extractions")
      .set({
        finished_at: now,
        error: "error" in outcome ? outcome.error : null,
      })
      .where("id", "=", id)
      .execute();
    await recordUsage(trx, "extraction", { source_id, snapshot_id }, usage);
    await announceRound(trx, source_id, now);
  });
}

// An admin has a snapshot extracted again, as after a model misread it or was down (design §8.2).
export async function requeueSnapshot(userId: number, id: number) {
  await db.transaction().execute(async (trx) => {
    // As recording a snapshot does, so that no later one comes in between.
    const notice = await trx
      .selectFrom("notices as n")
      .innerJoin("snapshots as s", "s.notice_id", "n.id")
      .select("n.id")
      .where("s.id", "=", id)
      .forNoKeyUpdate("n")
      .executeTakeFirst();
    if (!notice) throw new AppError(404, "not_found", "快照不存在");
    const latest = await trx
      .selectFrom("snapshots")
      .select((eb) => eb.fn.max("id").as("id"))
      .where("notice_id", "=", notice.id)
      .executeTakeFirstOrThrow();
    if (latest.id !== id) {
      throw new AppError(409, "superseded", "这条通知有更新的快照，只能重新抽取最新的那份");
    }
    await trx
      .updateTable("snapshots")
      .set({ queued_at: new Date() })
      .where("id", "=", id)
      .execute();
    await recordAudit(trx, {
      user_id: userId,
      action: "extract_again",
      target_type: "snapshot",
      target_id: id,
      detail: {},
    });
  });
}
