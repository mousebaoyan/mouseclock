import { sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import type { Actor } from "../../platform/access.ts";
import { recordAudit } from "../../platform/audit.ts";
import { db, pageOf } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { unix } from "../../platform/http.ts";
import { docsOf, extractionContext, mergeProgram } from "../crawl/extraction.ts";
import type { ExtractedProgram } from "../crawl/schemas.ts";
import { isColumn } from "../programs/fields.ts";
import type { Current } from "../programs/project.ts";
import {
  assertInOrder,
  deleteProgram,
  FIELD_REASONS,
  lockProgram,
  lockPrograms,
  moveVersions,
  REASONS,
  rebuild,
  resolveItem,
  stateOf,
  type ReviewReason,
} from "../programs/record.ts";
import type { AttachmentFailureKind, Evidence, Kind, StoredValue } from "../programs/schemas.ts";
import { announceNews } from "../reminders/follows.ts";
import { programGone } from "../reminders/subscriptions.ts";
import { feedbackGone } from "./feedback.ts";

// What people decide on the review page about extractions (design §12.2).

// How an item is accepted: for a program that couldn't be placed, the school's program to merge it
// into, or the college, cohort and kind of a new one; for a possible duplicate, the one it
// duplicates, or nothing to keep it. Other items take nothing.
export type Decision = { program_id?: number; college_id?: number; cohort?: number; kind?: Kind };

const PLACING_REASONS: ReviewReason[] = [
  "unknown_program",
  "unknown_college",
  "implausible_cohort",
];

type FieldPayload = { value: StoredValue; evidence: Evidence[]; confidence: number };

type ItemProgram = { id: number; name: string; college: string; school: string };
type UnreadAttachment = {
  name: string;
  failure: AttachmentFailureKind;
  detail: string;
};

function itemsQuery(reason: ReviewReason) {
  return db
    .selectFrom("review_items")
    .innerJoin("snapshots", "snapshots.id", "review_items.snapshot_id")
    .innerJoin("notices", "notices.id", "snapshots.notice_id")
    .select([
      "review_items.id",
      "review_items.created_at",
      "snapshots.id as snapshot_id",
      "notices.title as notice_title",
      "notices.url as notice_url",
      // The program the item is about, if there is one yet.
      sql<ItemProgram | null>`(
        select jsonb_build_object('id', p.id, 'name', p.name, 'college', c.name, 'school', s.name)
        from programs as p
        join colleges as c on c.id = p.college_id
        join schools as s on s.id = c.school_id
        where p.id = review_items.program_id
      )`.as("program"),
      // What extraction didn't see of the notice (design §12.2).
      sql<UnreadAttachment[]>`(
        select coalesce(jsonb_agg(jsonb_build_object(
          'name', a.name, 'failure', a.failure, 'detail', a.detail
        ) order by a.position), '[]')
        from attachments as a
        where a.snapshot_id = snapshots.id and a.failure is not null
      )`.as("unread_attachments"),
    ])
    .where("review_items.status", "=", "pending")
    .where("review_items.reason", "=", reason)
    .orderBy("review_items.id");
}

// The pending items of one reason, the first one with any when none is asked for, and how many
// of each reason wait.
export async function listReviewItems(query: {
  reason?: ReviewReason;
  page: number;
  per_page: number;
}) {
  const counts = await db
    .selectFrom("review_items")
    .select([sql<ReviewReason>`reason`.as("reason"), (eb) => eb.fn.countAll<number>().as("count")])
    .where("status", "=", "pending")
    .groupBy("reason")
    .execute();
  const reason =
    query.reason ?? REASONS.find((r) => counts.some((row) => row.reason === r)) ?? REASONS[0];
  const paging = { page: query.page, per_page: query.per_page };
  const found = FIELD_REASONS.includes(reason)
    ? await fieldItems(reason, paging)
    : reason === "no_deadline"
      ? await noticeItems(reason, paging)
      : await programItems(reason, paging);
  return {
    reason,
    counts: Object.fromEntries(counts.map((row) => [row.reason, row.count])),
    ...found,
  };
}

// A field held back: what the version said, and what the field is now, to compare.
async function fieldItems(reason: ReviewReason, paging: { page: number; per_page: number }) {
  const page = await pageOf(
    itemsQuery(reason)
      .innerJoin("program_versions", "program_versions.id", "review_items.version_id")
      .innerJoin("programs", "programs.id", "review_items.program_id")
      .select([
        sql<string>`review_items.key`.as("key"),
        sql<FieldPayload>`review_items.payload`.as("payload"),
        "program_versions.number as version",
        sql<Current | null>`programs.fields -> review_items.key`.as("current"),
        sql<number | null>`(
          select number from program_versions
          where id = (programs.fields -> review_items.key ->> 'version_id')::integer
        )`.as("current_version"),
      ]),
    paging,
  );
  return {
    ...page,
    items: page.items.map((row) => ({
      ...common(row),
      field: {
        key: row.key,
        version: row.version,
        ...row.payload,
        current: row.current && { value: row.current.value, version: row.current_version },
      },
      extracted: null,
    })),
  };
}

// Questions about the notice itself, which it answers.
async function noticeItems(reason: ReviewReason, paging: { page: number; per_page: number }) {
  const page = await pageOf(itemsQuery(reason), paging);
  return {
    ...page,
    items: page.items.map((row) => ({ ...common(row), field: null, extracted: null })),
  };
}

// A program from an extraction, with the school's colleges and programs to place it among.
async function programItems(reason: ReviewReason, paging: { page: number; per_page: number }) {
  const page = await pageOf(
    itemsQuery(reason).select([
      sql<ExtractedProgram>`review_items.payload`.as("payload"),
      "notices.source_id",
      "notices.published_on",
    ]),
    paging,
  );
  return {
    ...page,
    items: await Promise.all(
      page.items.map(async (row) => {
        const { colleges, programs } = await extractionContext(db, row.source_id, row.published_on);
        return {
          ...common(row),
          field: null,
          extracted: { program: row.payload, colleges, programs },
        };
      }),
    ),
  };
}

function common(row: {
  id: number;
  created_at: Date;
  snapshot_id: number;
  notice_title: string;
  notice_url: string;
  program: ItemProgram | null;
  unread_attachments: UnreadAttachment[];
}) {
  return {
    id: row.id,
    created_at: unix(row.created_at),
    notice: {
      title: row.notice_title,
      url: row.notice_url,
      snapshot_id: row.snapshot_id,
      unread_attachments: row.unread_attachments,
    },
    program: row.program,
  };
}

function notWaiting() {
  return new AppError(404, "not_found", "待审的条目不存在");
}

// The item to decide on, locked after its program and the one it goes into, as everything that
// changes a program locks it first; one already decided isn't decided again.
async function pendingItem(trx: Transaction<DB>, id: number, targetId?: number) {
  const found = await trx
    .selectFrom("review_items")
    .select("program_id")
    .where("id", "=", id)
    .executeTakeFirst();
  if (!found) throw notWaiting();
  await lockPrograms(
    trx,
    [found.program_id, targetId].filter((programId) => typeof programId === "number"),
  );
  const item = await trx
    .selectFrom("review_items")
    .select([
      "id",
      sql<ReviewReason>`reason`.as("reason"),
      "snapshot_id",
      "program_id",
      "version_id",
      "key",
      "status",
    ])
    .where("id", "=", id)
    // Unless a merge moved it before the lock.
    .where("program_id", "is not distinct from", found.program_id)
    .forUpdate()
    .executeTakeFirst();
  if (!item) throw notWaiting();
  if (item.status !== "pending") throw new AppError(409, "already_resolved", "这一条已经处理过了");
  return item;
}

type Item = Awaited<ReturnType<typeof pendingItem>>;

async function resolve(
  trx: Transaction<DB>,
  reviewer: Actor,
  item: Item,
  status: "accepted" | "rejected",
  decision: Decision,
) {
  await resolveItem(trx, item.id, status, reviewer.user_id);
  await recordAudit(trx, {
    user_id: reviewer.user_id,
    action: status === "accepted" ? "accept" : "reject",
    target_type: "review_item",
    target_id: item.id,
    detail: { via: reviewer.via, reason: item.reason, ...decision },
  });
}

// What a version said is turned down: the program is what it is without it (design §12.2).
export async function rejectReviewItem(reviewer: Actor, id: number) {
  await db.transaction().execute(async (trx) => {
    const item = await pendingItem(trx, id);
    await resolve(trx, reviewer, item, "rejected", {});
    if (item.program_id !== null) await rebuild(trx, item.program_id);
  });
}

// What accepting does depends on why the item waits (design §12.2). A decision the item has no
// use for is refused, not ignored, as the audit log keeps it.
export async function acceptReviewItem(reviewer: Actor, id: number, decision: Decision) {
  await db.transaction().execute(async (trx) => {
    const { program_id: programId, ...created } = decision;
    const item = await pendingItem(trx, id, programId);
    if (programId !== undefined && Object.keys(created).length > 0) {
      throw new AppError(400, "invalid_request", "选了项目就不用再选学院和届");
    }
    const reversed = item.program_id === null ? [] : (await stateOf(trx, item.program_id)).reversed;
    await resolve(trx, reviewer, item, "accepted", decision);
    if (PLACING_REASONS.includes(item.reason)) await placeProgram(trx, item, decision);
    else if (item.reason === "possible_duplicate" && programId !== undefined) {
      await mergeDuplicate(trx, reviewer, item, programId);
    } else if (Object.keys(decision).length > 0) {
      throw new AppError(400, "invalid_request", "这一条通过时不用选项目或学院");
    } else if (item.program_id !== null) {
      assertInOrder(
        // A yes to a value that still makes its window start after it ends does nothing.
        reversed.filter((r) => r.version_id !== item.version_id || r.key !== item.key),
        await rebuild(trx, item.program_id),
      );
    }
  });
}

// The notice an item came from and what the extraction made of it, with the school's colleges and
// programs, which are what it can be placed among.
async function noticeOf(trx: Transaction<DB>, item: Item) {
  const notice = await trx
    .selectFrom("review_items")
    .innerJoin("snapshots", "snapshots.id", "review_items.snapshot_id")
    .innerJoin("notices", "notices.id", "snapshots.notice_id")
    .select([
      sql<ExtractedProgram>`review_items.payload`.as("payload"),
      "notices.id as notice_id",
      "notices.source_id",
      "notices.published_on",
    ])
    .where("review_items.id", "=", item.id)
    .executeTakeFirstOrThrow();
  return {
    ...notice,
    ...(await extractionContext(trx, notice.source_id, notice.published_on)),
  };
}

async function hasVersion(trx: Transaction<DB>, programId: number, snapshotId: number) {
  const row = await trx
    .selectFrom("program_versions")
    .select("id")
    .where("program_id", "=", programId)
    .where("snapshot_id", "=", snapshotId)
    .executeTakeFirst();
  return row !== undefined;
}

// A program the extraction couldn't place goes where the reviewer says, merged as an extracted one is.
async function placeProgram(trx: Transaction<DB>, item: Item, decision: Decision) {
  const { payload, notice_id, published_on, colleges, programs } = await noticeOf(trx, item);
  let program: ExtractedProgram;
  if (decision.program_id !== undefined) {
    if (!programs.some((p) => p.id === decision.program_id)) {
      throw new AppError(404, "not_found", "这所学校没有这个项目");
    }
    if (await hasVersion(trx, decision.program_id, item.snapshot_id)) {
      throw new AppError(409, "already_merged", "这条通知已经是这个项目的一个版本了");
    }
    program = { ...payload, program_id: decision.program_id };
  } else {
    const { college_id, cohort, kind = payload.kind } = decision;
    if (college_id === undefined || cohort === undefined) {
      throw new AppError(400, "invalid_request", "要选一个项目，或者选好学院和届新建一个");
    }
    if (!colleges.some((c) => c.id === college_id)) {
      throw new AppError(404, "not_found", "这所学校没有这个学院");
    }
    program = { ...payload, program_id: undefined, college_id, cohort, kind };
  }
  const docs = await docsOf(trx, item.snapshot_id);
  await mergeProgram(trx, { id: item.snapshot_id, published_on }, docs, programs, program);
  // Its college's followers hear of it now (design §11.4); the rest of a round still being
  // crawled wait for the round.
  await announceNews(trx, { notice_id });
}

// A duplicate's versions, people's edits and decisions go on the original, and the duplicate is
// deleted. Its name, cohort and kind, as anyone set them, go with it.
async function mergeDuplicate(trx: Transaction<DB>, reviewer: Actor, item: Item, targetId: number) {
  const duplicateId = item.program_id;
  if (duplicateId === null) throw new Error(`Review item ${item.id} has no program`);
  if (targetId === duplicateId) {
    throw new AppError(400, "invalid_request", "要选原来的那个项目，不能是它自己");
  }
  const { programs } = await noticeOf(trx, item);
  if (!programs.some((p) => p.id === targetId)) {
    throw new AppError(404, "not_found", "这所学校没有这个项目");
  }
  // Both have a version from this snapshot, and a snapshot is one version of a program, not two.
  // Another snapshot of the same notice is the usual duplicate, though, and merges.
  const shared = await trx
    .selectFrom("program_versions as v")
    .innerJoin("program_versions as w", "w.snapshot_id", "v.snapshot_id")
    .select("v.id")
    .where("v.program_id", "=", duplicateId)
    .where("w.program_id", "=", targetId)
    .limit(1)
    .executeTakeFirst();
  if (shared) {
    throw new AppError(
      409,
      "already_merged",
      "两个项目都有同一份快照的版本，没法合并，请删掉多出来的那个",
    );
  }
  // What people set goes along where it still holds, not where a notice's value was let over it
  // since.
  const { edits } = await stateOf(trx, duplicateId);
  const lasting = edits.filter((edit) => !isColumn(edit.field)).map((edit) => edit.id);
  await moveVersions(trx, duplicateId, targetId);
  if (lasting.length > 0) {
    await trx
      .updateTable("edits")
      .set({ program_id: targetId })
      .where("id", "in", lasting)
      .execute();
  }
  await dropProgram(trx, reviewer, duplicateId, targetId);
  await rebuild(trx, targetId);
}

// Its subscriptions and feedback go with a deleted program, or on to the one kept.
async function dropProgram(
  trx: Transaction<DB>,
  reviewer: Actor,
  id: number,
  keptId: number | null,
) {
  await deleteProgram(trx, id, { kept_id: keptId, user_id: reviewer.user_id });
  await programGone(trx, id, keptId);
  await feedbackGone(trx, reviewer, id, keptId);
}

// An admin deletes a program that shouldn't be there, such as one made from a notice that isn't
// about admissions; its versions, snapshots and records stay (data-model.md).
export async function removeProgram(admin: Actor, id: number, reason: string) {
  await db.transaction().execute(async (trx) => {
    await lockProgram(trx, id);
    await dropProgram(trx, admin, id, null);
    await recordAudit(trx, {
      user_id: admin.user_id,
      action: "delete",
      target_type: "program",
      target_id: id,
      detail: { via: admin.via, reason },
    });
  });
}
