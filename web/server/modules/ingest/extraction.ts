import { sql, type Transaction } from "kysely";
import type { DB, Json, JsonObject } from "../../../db/types.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import type {
  ApplyValue,
  AttachmentFailureKind,
  Evidence,
  Kind,
  Role,
  TimeValue,
} from "../programs/schemas.ts";
import {
  applyStored,
  createProgram,
  nameAfterCall,
  storedEnds,
  toStoredFields,
  type StoredField,
} from "../programs/service.ts";
import { deadlineOf, inOrder, startOf } from "../programs/time.ts";
import type { ExtractedProgram, Usage } from "./schemas.ts";
import { extractionContext, noticeYear, recordUsage } from "./service.ts";

// Fields less sure than this wait on the review page (design §8.3); the extraction experiments
// will settle the number (design §8.5).
const CONFIDENT = 0.7;

// Why something waits on the review page instead of going on the table (design §8.3, §8.4), in
// the order the page lists them. Deciding on it means merging and versioning, so the items belong
// here rather than to review.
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
    // A snapshot no program came from and nothing waits for review on keeps its words but not its
    // files, which nobody needs (design §7.4).
    await trx
      .updateTable("attachments")
      .set({ data: null })
      .where("snapshot_id", "=", snapshotId)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb.selectFrom("program_versions").select("id").where("snapshot_id", "=", snapshotId),
          ),
        ),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb.selectFrom("review_items").select("id").where("snapshot_id", "=", snapshotId),
          ),
        ),
      )
      .execute();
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
