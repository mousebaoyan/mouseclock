import { sql, type Kysely, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import { AppError } from "../../platform/errors.ts";
import { GUESSED, type Doubt, type Part } from "../programs/project.ts";
import {
  addVersion,
  createProgram,
  dropAsked,
  holdForReview,
  lockPrograms,
  rebuild,
} from "../programs/record.ts";
import {
  windowsByLabel,
  type ApplyValue,
  type AttachmentFailureKind,
  type Evidence,
  type ExtractedFields,
  type Kind,
  type StoredValue,
  type TimeValue,
} from "../programs/schemas.ts";
import { applyOf } from "../programs/service.ts";
import { beijingYear, deadlineOf, startOf } from "../programs/time.ts";
import type { ExtractedProgram } from "./schemas.ts";

// Fields less sure than this wait on the review page (design §8.3); the extraction experiments
// will settle the number (design §8.5).
const CONFIDENT = 0.7;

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

// The cohorts a notice can be about run from the year it was published to two years on
// (design §8.3); a notice listed without a date counts as published today.
function noticeYear(publishedOn: string | null) {
  return publishedOn === null ? beijingYear(new Date()) : Number(publishedOn.slice(0, 4));
}

// What extraction checks a notice against (design §8.2): the colleges of the school, and the
// school's programs of the cohorts it can be about.
export async function extractionContext(
  trx: Kysely<DB>,
  sourceId: number,
  publishedOn: string | null,
) {
  const { school_id } = await trx
    .selectFrom("sources")
    .innerJoin("colleges", "colleges.id", "sources.college_id")
    .select("colleges.school_id")
    .where("sources.id", "=", sourceId)
    .executeTakeFirstOrThrow();
  const year = noticeYear(publishedOn);
  const colleges = await trx
    .selectFrom("colleges")
    .select(["id", "name"])
    .where("school_id", "=", school_id)
    .orderBy("id")
    .execute();
  const programs = await trx
    .selectFrom("programs as p")
    .innerJoin("colleges as c", "c.id", "p.college_id")
    .select([
      "p.id",
      "p.college_id",
      "p.cohort",
      "p.name",
      sql<Kind>`p.kind`.as("kind"),
      applyOf("p.fields").as("apply"),
    ])
    .where("c.school_id", "=", school_id)
    .where("p.deleted_at", "is", null)
    .where("p.cohort", ">=", year)
    .where("p.cohort", "<=", year + 2)
    .orderBy("p.id")
    .execute();
  return { published_on: publishedOn, colleges, programs };
}

// Checks an extraction and adds each of its programs to the one it is about as a version (design
// §8.3, §8.4). Whatever can't go on the table as it is waits on the review page. Extracted again,
// a snapshot's version of a program says what this extraction does, and a program this one leaves
// out keeps what the earlier one said.
export async function addExtraction(
  trx: Transaction<DB>,
  snapshot: { id: number; notice_id: number; source_id: number; published_on: string | null },
  programs: ExtractedProgram[],
) {
  const docs = await docsOf(trx, snapshot.id);
  for (const program of programs) assertUnresolved(docs, program);
  const context = await extractionContext(trx, snapshot.source_id, snapshot.published_on);
  const year = noticeYear(snapshot.published_on);
  const placed = await resumePrograms(trx, snapshot.notice_id, context.programs, programs);
  await dropAsked(
    trx,
    snapshot.id,
    placed.flatMap((p) => p.program_id ?? []),
  );
  // One may have been merged into another on the review page since the candidates were read.
  const named = await lockPrograms(
    trx,
    context.programs.filter((c) => placed.some((p) => p.program_id === c.id)).map((c) => c.id),
  );
  const misplaced = ({ college_id, cohort, program_id }: ExtractedProgram) => {
    if (!context.colleges.some((c) => c.id === college_id)) return "unknown_college";
    if (cohort < year || cohort > year + 2) return "implausible_cohort";
    return program_id === undefined || named.some((p) => p.id === program_id)
      ? null
      : "unknown_program";
  };
  for (const program of placed) {
    const reason = misplaced(program);
    if (reason) {
      await holdForReview(trx, [{ reason, snapshot_id: snapshot.id, payload: program }]);
    } else await mergeProgram(trx, snapshot, docs, context.programs, program);
  }
  // A snapshot no program came from and nothing waits for review on keeps its words but not its
  // files, which nobody needs (design §7.4).
  await trx
    .updateTable("attachments")
    .set({ data: null })
    .where("snapshot_id", "=", snapshot.id)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb.selectFrom("program_versions").select("id").where("snapshot_id", "=", snapshot.id),
        ),
      ),
    )
    .where((eb) =>
      eb.not(
        eb.exists(
          eb.selectFrom("review_items").select("id").where("snapshot_id", "=", snapshot.id),
        ),
      ),
    )
    .execute();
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

// Adds what a notice says of a program to it, or to a new one, and works it out anew; the program
// it names is locked. Returns the program's id.
export async function mergeProgram(
  trx: Transaction<DB>,
  snapshot: { id: number; published_on: string | null },
  docs: Docs,
  candidates: { college_id: number; cohort: number; kind: Kind }[],
  program: ExtractedProgram,
) {
  const { program_id: known, role, name, cohort, kind } = program;
  const programId = known ?? (await createProgram(trx, program));
  // A second batch is a program of its own (design §8.2), but so is a program the model failed to
  // recognise; a person tells them apart when the models don't agree.
  if (
    known === undefined &&
    !program.checked?.includes("new") &&
    candidates.some(
      (c) => c.college_id === program.college_id && c.cohort === cohort && c.kind === kind,
    )
  ) {
    await holdForReview(trx, [
      {
        reason: "possible_duplicate",
        snapshot_id: snapshot.id,
        program_id: programId,
        payload: program,
      },
    ]);
  }
  const parts = partsOf(program.fields);
  const versionId = await addVersion(trx, programId, {
    snapshot_id: snapshot.id,
    role,
    name,
    cohort,
    kind,
    fields: Object.fromEntries(
      parts.map(({ key, value, evidence, confidence }) => [key, { value, evidence, confidence }]),
    ),
    doubts: doubtsOf(program, parts, snapshot.published_on, docs),
  });
  const unresolved = program.unresolved_dates?.filter(
    (date) => role !== "result" || !date.field.startsWith("apply."),
  );
  if (unresolved?.length) {
    await holdForReview(trx, [
      {
        reason: "unparsed_date",
        snapshot_id: snapshot.id,
        program_id: programId,
        version_id: versionId,
        payload: { ...program, unresolved_dates: unresolved },
      },
    ]);
  }
  await rebuild(trx, programId);
  return programId;
}

type GivenPart = Part & { key: string; checked?: true };

// The fields as programs keep them, a part each for the fields made of parts, keyed by the field
// and the part: `apply:end`, `event:mode`, and `dates:` with the label of each other date. A later
// notice that states only some parts, such as a new deadline, then replaces those and keeps the
// rest (design §8.4).
function partsOf({ apply, event, dates, ...rest }: ExtractedFields): GivenPart[] {
  return [
    ...(apply ? split("apply", apply.value, apply) : []),
    ...(event ? split("event", event.value, event) : []),
    ...(dates ? split("dates", windowsByLabel(dates.value), dates) : []),
    ...Object.entries(rest).map(([key, entry]) => ({ key, ...entry })),
  ];
}

function split(
  field: string,
  value: Record<string, StoredValue>,
  support: Omit<GivenPart, "key" | "value">,
): GivenPart[] {
  return Object.entries(value).map(([part, v]) => ({
    ...support,
    key: `${field}:${part}`,
    value: v,
  }));
}

// What keeps a program's fields from going on the table unseen (design §8.3), by key; `apply:end`
// with no_deadline for a call that gives none.
function doubtsOf(
  { role, fields, unresolved_dates, checked }: ExtractedProgram,
  parts: GivenPart[],
  publishedOn: string | null,
  docs: Docs,
) {
  const apply = fields.apply?.value;
  const early =
    apply?.end !== undefined &&
    publishedOn !== null &&
    deadlineOf(apply.end) <= startOf({ date: publishedOn });
  const doubts: Record<string, Doubt> = {};
  for (const part of parts) {
    const unsure = !part.checked && part.confidence < CONFIDENT;
    // First, as a guess isn't asked about, whatever else is wrong with it.
    if (unsure && GUESSED.includes(part.key)) doubts[part.key] = "low_confidence";
    else if (!evidenceFound(docs, part.evidence)) doubts[part.key] = "evidence_not_found";
    else if (!part.checked && fromPictures(docs, part.evidence)) {
      doubts[part.key] = "evidence_in_picture";
    } else if (unsure) doubts[part.key] = "low_confidence";
    else if (early && part.key.startsWith("apply:")) doubts[part.key] = "implausible";
  }
  // The second model didn't see an attachment that wasn't read either.
  const confirmed =
    checked?.includes("no_deadline") && docs.attachments.every((a) => a.failure === null);
  if (
    role === "call" &&
    apply?.end === undefined &&
    !apply?.rolling &&
    !unresolved_dates?.some((date) => date.field === "apply.end") &&
    !confirmed
  ) {
    doubts["apply:end"] = "no_deadline";
  }
  return doubts;
}

// A time extraction couldn't tell stands in the notice, and isn't given as told too.
function assertUnresolved(docs: Docs, { fields, unresolved_dates = [] }: ExtractedProgram) {
  for (const { field, text, evidence } of unresolved_dates) {
    if (
      !evidenceFound(docs, evidence) ||
      !evidence.some((e) => squash(e.quote).includes(squash(text)))
    ) {
      throw new AppError(400, "invalid_request", "未识别日期的原文与证据不符");
    }
    const given = {
      "apply.start": fields.apply?.value.start,
      "apply.end": fields.apply?.value.end,
      "event.start": fields.event?.value.start,
      "event.end": fields.event?.value.end,
      dates: undefined,
    };
    if (given[field] !== undefined) {
      throw new AppError(400, "invalid_request", "未识别的时间不能同时提交换算值");
    }
  }
}
