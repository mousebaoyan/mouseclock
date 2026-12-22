import { isDeepStrictEqual } from "node:util";
import { sql, type Transaction } from "kysely";
import type { DB, Json } from "../../../db/types.ts";
import type { Actor, Via } from "../../platform/access.ts";
import { recordAudit } from "../../platform/audit.ts";
import { db, pageOf } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { unix } from "../../platform/http.ts";
import { holdEditing, restoreEditing, revokeEditing } from "../accounts/service.ts";
import {
  assertInOrder,
  lockPrograms,
  lockProgram,
  rebuild,
  stateOf,
  valueAt,
} from "../programs/record.ts";
import { windowsByLabel, type ProgramColumns, type StoredValue } from "../programs/schemas.ts";
import type { DisputeResult, ProgramEdit } from "./schemas.ts";

type FieldEdits = Omit<ProgramEdit, keyof typeof ProgramColumns.shape | "reason" | "basis">;
// A place of a program, a field's key or name, cohort or kind, and its new value; null clears it.
type Change = { field: string; value: StoredValue | null };

// For a jsonb column of edits, where SQL's NULL is "none".
function json(value: Json | null) {
  return value === null ? null : JSON.stringify(value);
}

// What an edit asks of each place: a field made of parts sets each part it has and clears the ones
// of `keys`, those the program has now, that it no longer has.
function fieldChanges({ apply, event, dates, ...rest }: FieldEdits, keys: string[]): Change[] {
  return [
    ...partChanges("apply", apply, keys),
    ...partChanges("event", event, keys),
    ...partChanges("dates", dates && windowsByLabel(dates), keys),
    ...Object.entries(rest).map(([field, value]) => ({ field, value })),
  ];
}

function partChanges(
  field: string,
  value: Record<string, StoredValue> | null | undefined,
  keys: string[],
): Change[] {
  if (value === undefined) return [];
  const set = Object.entries(value ?? {}).map(([part, v]) => ({
    field: `${field}:${part}`,
    value: v,
  }));
  const cleared = keys
    .filter((key) => key.startsWith(`${field}:`) && !set.some((change) => change.field === key))
    .map((key) => ({ field: key, value: null }));
  return [...set, ...cleared];
}

// A direct edit (design §12.4) of one place or several, held against later notices.
export async function editProgram(
  actor: Actor,
  programId: number,
  { reason, basis, name, cohort, kind, ...fields }: ProgramEdit,
) {
  const ids = await db.transaction().execute(async (trx) => {
    await holdEditing(trx, actor.user_id);
    const program = await lockProgram(trx, programId);
    const edits = await writeEdits(
      trx,
      actor,
      program,
      [
        ...Object.entries({ name, cohort, kind }).flatMap(([field, value]) =>
          value === undefined ? [] : [{ field, value }],
        ),
        ...fieldChanges(fields, Object.keys(program.fields)),
      ],
      { reason, basis, feedback_id: null },
    );
    if (edits.length === 0) throw new AppError(400, "no_change", "改后的值和现在的一样");
    return edits;
  });
  const rows = await editsQuery().where("edits.id", "in", ids).orderBy("edits.id").execute();
  return { edits: rows.map(toEdit) };
}

// A row of edits for each place whose value changes, an accepted edit request's the reviewer's and
// linked to it (design §12.2). Returns the edits' ids.
export async function writeEdits(
  trx: Transaction<DB>,
  actor: Actor,
  program: Awaited<ReturnType<typeof lockProgram>>,
  changes: Change[],
  why: { reason: string; basis: string; feedback_id: number | null },
) {
  const changed = changes
    .map((change) => ({ ...change, old: valueAt(program, change.field) }))
    .filter(({ old, value }) => !isDeepStrictEqual(old, value));
  if (changed.length === 0) return [];
  const { reversed } = await stateOf(trx, program.id);
  const edits = await trx
    .insertInto("edits")
    .values(
      changed.map(({ field, old, value }) => ({
        program_id: program.id,
        field,
        old_value: json(old),
        new_value: json(value),
        ...why,
        user_id: actor.user_id,
        via: actor.via,
      })),
    )
    .returning("id")
    .execute();
  assertInOrder(reversed, await rebuild(trx, program.id));
  return edits.map((edit) => edit.id);
}

// Takes an edit back: the program is what it is without it (design §12.4). Null, changing nothing,
// once the program no longer has its value from the edit: someone changed the place since, even
// back to the same value, let a notice's value over it or reverted it already.
async function revert(
  trx: Transaction<DB>,
  actor: Actor,
  { id, program_id }: { id: number; program_id: number },
) {
  const before = await stateOf(trx, program_id);
  const edit = [...before.pins.values()].find((pin) => pin.id === id);
  if (!edit) return null;
  const { id: revertId } = await trx
    .insertInto("edits")
    .values({
      program_id,
      field: edit.field,
      old_value: json(edit.new_value),
      user_id: actor.user_id,
      via: actor.via,
      reverts_id: id,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const after = await rebuild(trx, program_id);
  await trx
    .updateTable("edits")
    .set({ new_value: json(valueAt(await lockProgram(trx, program_id), edit.field)) })
    .where("id", "=", revertId)
    .execute();
  return { id: revertId, before, after };
}

export async function revertEdit(actor: Actor, editId: number) {
  const id = await db.transaction().execute(async (trx) => {
    const edit = await trx
      .selectFrom("edits")
      .select(["id", "program_id"])
      .where("id", "=", editId)
      .executeTakeFirst();
    if (!edit) throw new AppError(404, "not_found", "修改记录不存在");
    await holdEditing(trx, actor.user_id);
    await lockProgram(trx, edit.program_id);
    const reverted = await revert(trx, actor, edit);
    if (reverted === null) {
      throw new AppError(
        409,
        "edit_superseded",
        "这一项在这次修改之后又改过或撤销过，要先撤销后来的那次",
      );
    }
    assertInOrder(reverted.before.reversed, reverted.after);
    return reverted.id;
  });
  return { edit: toEdit(await editsQuery().where("edits.id", "=", id).executeTakeFirstOrThrow()) };
}

// Someone's edits, the latest first, with their programs, those still there, locked. A merge the
// locks waited for has moved its duplicate's edits on, so they are read again until they stay.
async function lockEdited(trx: Transaction<DB>, userId: number) {
  const read = () =>
    trx
      .selectFrom("edits")
      .select(["id", "program_id"])
      .where("user_id", "=", userId)
      .orderBy("id", "desc")
      .execute();
  let edits = await read();
  for (;;) {
    await sql`savepoint edited`.execute(trx);
    const programs = await lockPrograms(
      trx,
      edits.map((edit) => edit.program_id),
    );
    const now = await read();
    if (isDeepStrictEqual(now, edits)) {
      return edits.filter((edit) => programs.some((p) => p.id === edit.program_id));
    }
    edits = now;
    // Lets go of the ones locked, as programs are locked in the order of their ids.
    await sql`rollback to savepoint edited`.execute(trx);
  }
}

// An admin undoes all someone's edits, the latest first, and takes back their editing (design
// §12.4). Edits others changed since are kept: theirs are the later word.
export async function revokeEdits(actor: Actor, userId: number) {
  return db.transaction().execute(async (trx) => {
    await revokeEditing(trx, userId);
    const edits = await lockEdited(trx, userId);
    const reverted: number[] = [];
    for (const edit of edits) if (await revert(trx, actor, edit)) reverted.push(edit.id);
    await recordAudit(trx, {
      user_id: actor.user_id,
      action: "revoke_edits",
      target_type: "user",
      target_id: userId,
      detail: { via: actor.via, reverted },
    });
    return { reverted: reverted.length, kept: edits.length - reverted.length };
  });
}

export async function restoreEdits(actor: Actor, userId: number) {
  await db.transaction().execute(async (trx) => {
    await restoreEditing(trx, userId);
    await recordAudit(trx, {
      user_id: actor.user_id,
      action: "restore_edits",
      target_type: "user",
      target_id: userId,
      detail: { via: actor.via },
    });
  });
}

// Unaliased, as pageOf takes the tables by name.
function editsQuery() {
  return db
    .selectFrom("edits")
    .innerJoin("users", "users.id", "edits.user_id")
    .select((eb) => [
      "edits.id",
      "edits.field",
      sql<StoredValue | null>`edits.old_value`.as("old_value"),
      sql<StoredValue | null>`edits.new_value`.as("new_value"),
      "edits.reason",
      "edits.basis",
      "edits.user_id",
      "users.display_name",
      sql<Via>`edits.via`.as("via"),
      "edits.reverts_id",
      "edits.feedback_id",
      // PostgreSQL answers exists with a boolean; Kysely types it for every database.
      eb
        .exists(
          eb.selectFrom("edits as r").select("r.id").whereRef("r.reverts_id", "=", "edits.id"),
        )
        .$castTo<boolean>()
        .as("reverted"),
      "edits.created_at",
    ]);
}

type EditRow = Awaited<ReturnType<ReturnType<typeof editsQuery>["executeTakeFirstOrThrow"]>>;

function toEdit({ user_id, display_name, created_at, ...edit }: EditRow) {
  return { ...edit, user: { id: user_id, display_name }, created_at: unix(created_at) };
}

export async function listProgramEdits(programId: number) {
  const [program, rows, reviews] = await Promise.all([
    db
      .selectFrom("programs")
      .select("id")
      .where("id", "=", programId)
      .where("deleted_at", "is", null)
      .executeTakeFirst(),
    editsQuery().where("edits.program_id", "=", programId).orderBy("edits.id", "desc").execute(),
    db
      .selectFrom("disputes")
      .innerJoin("users", "users.id", "disputes.resolved_by")
      .select([
        "users.id",
        "users.display_name",
        // Not null once reviewed, as all these are.
        sql<Date>`disputes.resolved_at`.as("resolved_at"),
        sql<DisputeResult>`disputes.result`.as("result"),
        sql<string>`disputes.note`.as("note"),
      ])
      .where("disputes.program_id", "=", programId)
      .where("disputes.resolved_at", "is not", null)
      .orderBy("disputes.resolved_at", "desc")
      .execute(),
  ]);
  if (!program) throw new AppError(404, "not_found", "项目不存在");
  return {
    edits: rows.map(toEdit),
    reviews: reviews.map(({ id, display_name, resolved_at, result, note }) => ({
      by: { id, display_name },
      at: unix(resolved_at),
      result,
      note,
    })),
  };
}

// The latest edits across the site, for everyone signed in (design §12.4).
export async function listRecentEdits(paging: { page: number; per_page: number }) {
  const page = await pageOf(
    editsQuery()
      .innerJoin("programs", "programs.id", "edits.program_id")
      .innerJoin("colleges", "colleges.id", "programs.college_id")
      .innerJoin("schools", "schools.id", "colleges.school_id")
      .select([
        "programs.id as program_id",
        "programs.name as program_name",
        "schools.name as school",
        "colleges.name as college",
      ])
      .where("programs.deleted_at", "is", null)
      .orderBy("edits.id", "desc"),
    paging,
  );
  return {
    ...page,
    items: page.items.map(({ program_id, program_name, school, college, ...row }) => ({
      ...toEdit(row),
      program: { id: program_id, name: program_name, school, college },
    })),
  };
}
