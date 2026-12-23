import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely, type Transaction } from "kysely";
import type { DB, Json } from "../../../db/types.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import {
  project,
  windowName,
  type Current,
  type Decision,
  type Edit,
  type Facts,
  type State,
  type Version,
} from "./project.ts";
import type { Kind, Role, StoredValue } from "./schemas.ts";
import { closesAt, deadlineOf, startOf, timeOf } from "./time.ts";

// Programs as the database keeps them: what is known of each, and a copy of what project() makes of
// it for everything that reads programs. Whoever adds to what is known, a version, an edit or a
// decision, locks the program first and calls rebuild() after.

// Why something waits on the review page instead of going on the table (design §8.3, §8.4), in
// the order the page lists them.
export const REASONS = [
  // a program's time
  "unparsed_date",
  "no_deadline",
  // a field held back from a version
  "conflicts_edit",
  "implausible",
  "evidence_not_found",
  "evidence_in_picture",
  "low_confidence",
  // where a program from an extraction goes
  "unknown_program",
  "unknown_college",
  "implausible_cohort",
  "possible_duplicate",
] as const;
export type ReviewReason = (typeof REASONS)[number];

export const FIELD_REASONS: ReviewReason[] = [
  "conflicts_edit",
  "implausible",
  "evidence_not_found",
  "evidence_in_picture",
  "low_confidence",
];
// The ones project() asks, which come and go with what is known; the rest are asked once.
const ASKED: ReviewReason[] = [...FIELD_REASONS, "no_deadline"];

type ReviewItem = {
  reason: ReviewReason;
  snapshot_id: number;
  program_id?: number;
  version_id?: number;
  key?: string | null;
  payload: Json | null;
};

export async function holdForReview(trx: Transaction<DB>, items: ReviewItem[]) {
  if (items.length === 0) return;
  await trx
    .insertInto("review_items")
    .values(
      items.map((item) => ({ ...item, payload: item.payload && JSON.stringify(item.payload) })),
    )
    .execute();
}

// A snapshot extracted again: what the earlier extraction asked once, of a program it couldn't
// place or a time of one of `programIds`, is asked anew if it still stands. Whether a program is a
// duplicate stays to be told, and what project() asks comes and goes by itself.
export async function dropAsked(trx: Transaction<DB>, snapshotId: number, programIds: number[]) {
  await trx
    .deleteFrom("review_items")
    .where("snapshot_id", "=", snapshotId)
    .where("reason", "not in", [...ASKED, "possible_duplicate"])
    .where((eb) =>
      eb.or([
        eb("program_id", "is", null),
        ...(programIds.length > 0 ? [eb("program_id", "in", programIds)] : []),
      ]),
    )
    .where("status", "=", "pending")
    .execute();
}

function notFound(): never {
  throw new AppError(404, "not_found", "项目不存在");
}

// Programs about to change, locked until the change is in: those of `ids` still there. By id, so
// two that lock several don't wait on each other.
export async function lockPrograms(trx: Transaction<DB>, ids: number[]) {
  if (ids.length === 0) return [];
  return trx
    .selectFrom("programs")
    .select([
      "id",
      "name",
      "cohort",
      sql<Kind>`kind`.as("kind"),
      sql<Partial<Record<string, Current>>>`fields`.as("fields"),
    ])
    .where("id", "in", ids)
    .where("deleted_at", "is", null)
    .orderBy("id")
    .forUpdate()
    .execute();
}

export async function lockProgram(trx: Transaction<DB>, id: number) {
  return (await lockPrograms(trx, [id])).at(0) ?? notFound();
}

type Program = Awaited<ReturnType<typeof lockProgram>>;

// What a program has at a field key, or at name, cohort or kind; null for nothing.
export function valueAt(program: Program, field: string): StoredValue | null {
  if (field === "name" || field === "cohort" || field === "kind") return program[field];
  return program.fields[field]?.value ?? null;
}

// A program for its first version to be added to.
export async function createProgram(
  trx: Transaction<DB>,
  {
    college_id,
    cohort,
    kind,
    name,
  }: Pick<Version, "cohort" | "kind" | "name"> & {
    college_id: number;
  },
) {
  const { id } = await trx
    .insertInto("programs")
    .values({ college_id, cohort, kind, name, closes_at: closesAt(null, null, cohort) })
    .returning("id")
    .executeTakeFirstOrThrow();
  return id;
}

// What a snapshot says of a program; extracted again, it says this instead, and what people decided
// about the values it still gives stands.
export async function addVersion(
  trx: Transaction<DB>,
  programId: number,
  {
    snapshot_id,
    fields,
    doubts,
    ...said
  }: Omit<Version, "id" | "number" | "notice_id" | "published_on" | "at">,
) {
  const reading = { ...said, fields: JSON.stringify(fields), doubts: JSON.stringify(doubts) };
  const { id } = await trx
    .insertInto("program_versions")
    .values({
      program_id: programId,
      snapshot_id,
      number: sql<number>`(
        select coalesce(max(number), 0) + 1 from program_versions where program_id = ${programId}
      )`,
      ...reading,
      changes: [],
    })
    .onConflict((oc) => oc.columns(["program_id", "snapshot_id"]).doUpdateSet(reading))
    .returning("id")
    .executeTakeFirstOrThrow();
  return id;
}

// In seconds, to the microsecond, which a Date would drop.
function secondsOf(column: string) {
  return sql<number>`extract(epoch from ${sql.ref(column)})::float8`;
}

async function factsOf(trx: Kysely<DB>, programId: number): Promise<Facts> {
  const versions = await trx
    .selectFrom("program_versions as v")
    .innerJoin("snapshots as s", "s.id", "v.snapshot_id")
    .innerJoin("notices as n", "n.id", "s.notice_id")
    .select([
      "v.id",
      "v.number",
      "s.notice_id",
      "v.snapshot_id",
      sql<Role>`v.role`.as("role"),
      "v.name",
      "v.cohort",
      sql<Kind>`v.kind`.as("kind"),
      "n.published_on",
      sql<Version["fields"]>`v.fields`.as("fields"),
      sql<Version["doubts"]>`v.doubts`.as("doubts"),
      secondsOf("v.created_at").as("at"),
    ])
    .where("v.program_id", "=", programId)
    .execute();
  const edits: Edit[] = await trx
    .selectFrom("edits as e")
    .select([
      "e.id",
      "e.field",
      sql<StoredValue | null>`e.new_value`.as("new_value"),
      secondsOf("e.created_at").as("at"),
    ])
    .where("e.program_id", "=", programId)
    .where("e.reverts_id", "is", null)
    .where((eb) =>
      eb.not(
        eb.exists(eb.selectFrom("edits as r").select("r.id").whereRef("r.reverts_id", "=", "e.id")),
      ),
    )
    .execute();
  const decisions = await trx
    .selectFrom("review_items")
    .select([
      sql<number>`version_id`.as("version_id"),
      "key",
      sql<StoredValue | null>`payload -> 'value'`.as("value"),
      sql<Decision["status"]>`status`.as("status"),
      secondsOf("resolved_at").as("at"),
    ])
    .where("program_id", "=", programId)
    .where("reason", "in", ASKED)
    .where("status", "!=", "pending")
    .execute();
  return { versions, edits, decisions };
}

// What is known of a program now makes of it, for a change to it to be compared with.
export async function stateOf(trx: Transaction<DB>, id: number) {
  return project(await factsOf(trx, id));
}

// Works a program out from what is known of it now, and keeps the result.
export async function rebuild(trx: Transaction<DB>, id: number) {
  const state = await stateOf(trx, id);
  const { name, cohort, kind } = state;
  const fields = Object.fromEntries(state.fields);
  const was = await trx
    .selectFrom("programs")
    .select(["name", "cohort", "kind", sql<typeof fields>`fields`.as("fields")])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  const same =
    isDeepStrictEqual([was.name, was.cohort, was.kind], [name, cohort, kind]) &&
    isDeepStrictEqual(valuesOf(was.fields), valuesOf(fields));
  const time = (key: string) => timeOf(state.fields.get(key)?.value);
  const start = time("apply:start");
  const end = time("apply:end");
  const deadline = end ? deadlineOf(end) : null;
  await trx
    .updateTable("programs")
    .set({
      name,
      cohort,
      kind,
      fields: JSON.stringify(fields),
      apply_start: start ? startOf(start) : null,
      apply_deadline: deadline,
      closes_at: closesAt(deadline, time("event:end") ?? time("event:start") ?? null, cohort),
      revision: sql`revision + 1`,
      // Checked by someone as it was, it waits to be checked again (§9.2).
      ...(same ? {} : { verified_by: null, verified_at: null }),
    })
    .where("id", "=", id)
    .execute();
  for (const [versionId, changes] of state.changes) {
    const replaced = JSON.stringify(state.replaced.get(versionId));
    await trx
      .updateTable("program_versions")
      .set({ changes, replaced })
      .where("id", "=", versionId)
      .where(sql<boolean>`(changes, replaced) IS DISTINCT FROM (${changes}, ${replaced}::jsonb)`)
      .execute();
  }
  await ask(trx, id, state);
  return state;
}

function valuesOf(fields: Record<string, Current>) {
  return Object.fromEntries(Object.entries(fields).map(([key, { value }]) => [key, value]));
}

// The review page's questions about a program are the ones it has now; one asked already stays the
// item it is.
async function ask(trx: Transaction<DB>, programId: number, { questions }: State) {
  const rows = await trx
    .selectFrom("review_items")
    .select(["id", "reason", "version_id", "key", "payload"])
    .where("program_id", "=", programId)
    .where("reason", "in", ASKED)
    .where("status", "=", "pending")
    .execute();
  const waiting = rows.map(({ id, ...item }) => ({ id, item }));
  const asking = questions.map(({ reason, version, key }) => ({
    snapshot_id: version.snapshot_id,
    item: {
      reason,
      version_id: version.id,
      key,
      payload: key === null ? null : version.fields[key],
    },
  }));
  const over = waiting.filter(({ item }) => !asking.some((q) => isDeepStrictEqual(q.item, item)));
  if (over.length > 0) {
    await trx
      .deleteFrom("review_items")
      .where(
        "id",
        "in",
        over.map(({ id }) => id),
      )
      .execute();
  }
  await holdForReview(
    trx,
    asking
      .filter(({ item }) => !waiting.some((w) => isDeepStrictEqual(w.item, item)))
      .map(({ snapshot_id, item }) => ({ ...item, snapshot_id, program_id: programId })),
  );
}

// Turns down what a person did if a window starts after it ends for it (design §12.4): a notice's
// value held back that wasn't, or both ends as people set them.
export function assertInOrder(before: State["reversed"], { reversed }: State) {
  const windows = new Set(
    reversed
      .filter((now) => !before.some((was) => isDeepStrictEqual(was, now)))
      .map(({ key }) => windowName(key)),
  );
  if (windows.size > 0) {
    throw new AppError(400, "reversed_window", `${[...windows].join("、")}的开始晚于结束`);
  }
}

// A decision on the review page, by the database's clock, as versions and edits are timed by.
export async function resolveItem(
  trx: Transaction<DB>,
  id: number,
  status: Decision["status"],
  userId: number,
) {
  await trx
    .updateTable("review_items")
    .set({ status, resolved_by: userId, resolved_at: sql<Date>`clock_timestamp()` })
    .where("id", "=", id)
    .execute();
}

// A merged program's versions go on the one kept, after its own, with what people decided about
// them and what waits on them (design §12.2). They are new to it, so what people set there is
// asked about again where they say otherwise. A snapshot is one version of a program, so of two
// from the same one, the one kept has its own.
export async function moveVersions(trx: Transaction<DB>, id: number, keptId: number) {
  const moved = await trx
    .updateTable("program_versions as v")
    .from(
      trx
        .selectFrom("program_versions")
        .select(["id", sql<number>`row_number() over (order by number)`.as("place")])
        .where("program_id", "=", id)
        .where("snapshot_id", "not in", (eb) =>
          eb.selectFrom("program_versions").select("snapshot_id").where("program_id", "=", keptId),
        )
        .as("m"),
    )
    .set({
      program_id: keptId,
      number: sql<number>`m.place + (
        select max(number) from program_versions where program_id = ${keptId}
      )`,
      created_at: sql<Date>`default`,
    })
    .whereRef("v.id", "=", "m.id")
    .returning("v.id")
    .execute();
  if (moved.length === 0) return;
  await trx
    .updateTable("review_items")
    .set({ program_id: keptId })
    .where(
      "version_id",
      "in",
      moved.map((version) => version.id),
    )
    .execute();
}

// A program an admin deleted, or one merged into another (design §12.2); it stays for the record,
// and what still waits on it has nothing left to decide. A merged one's links lead to where it went,
// and so do those of the ones merged into it before, so a link never has to be followed twice.
export async function deleteProgram(
  trx: Transaction<DB>,
  id: number,
  { kept_id, user_id }: { kept_id: number | null; user_id: number },
) {
  await trx
    .updateTable("programs")
    .set({ deleted_at: new Date(), merged_into: kept_id })
    .where("id", "=", id)
    .execute();
  await trx
    .updateTable("review_items")
    .set({ status: "rejected", resolved_by: user_id, resolved_at: new Date() })
    .where("program_id", "=", id)
    .where("status", "=", "pending")
    .execute();
  if (kept_id === null) return;
  await trx
    .updateTable("programs")
    .set({ merged_into: kept_id })
    .where("merged_into", "=", id)
    .execute();
  // Records of applying go along; one who kept a record on both keeps the later one (§9.4).
  await trx
    .insertInto("applications")
    .columns(["user_id", "program_id", "stage", "note", "updated_at"])
    .expression((eb) =>
      eb
        .selectFrom("applications")
        .select(["user_id", eb.val(kept_id).as("program_id"), "stage", "note", "updated_at"])
        .where("program_id", "=", id),
    )
    .onConflict((oc) =>
      oc
        .columns(["user_id", "program_id"])
        .doUpdateSet((eb) => ({
          stage: eb.ref("excluded.stage"),
          note: eb.ref("excluded.note"),
          updated_at: eb.ref("excluded.updated_at"),
        }))
        .whereRef("applications.updated_at", "<", "excluded.updated_at"),
    )
    .execute();
  await trx.deleteFrom("applications").where("program_id", "=", id).execute();
}

// Someone checked all of a program's fields against the original (design §9.2).
export async function verifyProgram(id: number, userId: number) {
  const row = await db
    .updateTable("programs")
    .set({ verified_by: userId, verified_at: new Date() })
    .where("id", "=", id)
    .where("deleted_at", "is", null)
    .returning("id")
    .executeTakeFirst();
  if (!row) notFound();
}

// Every program worked out anew, as the site starts: a release that changes the rules reaches the
// ones there with it.
export async function rebuildAll() {
  const programs = await db
    .selectFrom("programs")
    .select("id")
    .where("deleted_at", "is", null)
    .execute();
  for (const { id } of programs) {
    await db.transaction().execute(async (trx) => {
      const live = await lockPrograms(trx, [id]);
      if (live.length > 0) await rebuild(trx, id);
    });
  }
}
