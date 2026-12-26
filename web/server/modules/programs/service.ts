import { sql, type ExpressionBuilder, type RawBuilder } from "kysely";
import type { DB } from "../../../db/types.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { unix } from "../../platform/http.ts";
import { tagsOf } from "../schools/college-tags.ts";
import { logoOf } from "../schools/service.ts";
import { fieldLabel, formatValue, inFieldOrder } from "./fields.ts";
import { KIND_LABELS } from "./kinds.ts";
import type { Replaced } from "./project.ts";
import { sanitizeSnapshot } from "./sanitize.ts";
import type {
  ApplyValue,
  Attachment,
  Kind,
  ProgramFields,
  ProgramFilters,
  Role,
  StoredValue,
} from "./schemas.ts";
import { matchesSearch } from "./search.ts";
import { formatApply, startOf, statusOf, windowOf } from "./time.ts";

// The apply field put back together from its parts, null without any; `fields` is the column holding
// the program's fields.
export function applyOf(fields: string) {
  const part = (key: string) => sql`${sql.ref(fields)} -> ${sql.lit(`apply:${key}`)} -> 'value'`;
  return sql<ApplyValue | null>`nullif(jsonb_strip_nulls(jsonb_build_object(
    'start', ${part("start")}, 'end', ${part("end")}, 'rolling', ${part("rolling")}
  )), '{}')`;
}

// The notice a program links to as its original, on the table and its page: the latest call's,
// or the latest version's if no call was found. Every program is made with its first version.
export function originalNotice(eb: ExpressionBuilder<DB & { p: DB["programs"] }, "p">) {
  return eb
    .selectFrom("program_versions as v")
    .innerJoin("snapshots as sn", "sn.id", "v.snapshot_id")
    .innerJoin("notices as n", "n.id", "sn.notice_id")
    .select(["n.title", "n.url", "n.published_on", "n.removed_at"])
    .whereRef("v.program_id", "=", "p.id")
    .orderBy(sql`v.role = 'call'`, "desc")
    .orderBy("v.number", "desc")
    .limit(1)
    .as("notice");
}

// How many members subscribe to a program (design §11.3); `program` is the column holding its id.
function subscribersOf(program: string) {
  return sql<number>`(select count(*)::int from subscriptions where program_id = ${sql.ref(program)})`;
}

// Whether a program is disputed (design §12.3), until an admin reviews it.
function disputedOf(program: string) {
  return sql<boolean>`exists (
    select from disputes where program_id = ${sql.ref(program)} and resolved_at is null
  )`;
}

// The programs as the table lists them (design §10).
function tableQuery() {
  return db
    .selectFrom("programs as p")
    .innerJoin("colleges as c", "c.id", "p.college_id")
    .innerJoin("schools as s", "s.id", "c.school_id")
    .innerJoinLateral(originalNotice, (join) => join.onTrue())
    .select([
      "p.id",
      "p.cohort",
      "p.name",
      "p.apply_start",
      "p.apply_deadline",
      "p.closes_at",
      sql<Kind>`p.kind`.as("kind"),
      applyOf("p.fields").as("apply"),
      subscribersOf("p.id").as("subscribers"),
      disputedOf("p.id").as("disputed"),
      "s.name as school_name",
      "s.short_names as school_short_names",
      "s.tier as school_tier",
      logoOf("s.id").as("school_logo"),
      "c.id as college_id",
      "c.name as college_name",
      "c.region as college_region",
      "c.directions as college_directions",
      tagsOf("c.id").as("college_tags"),
      "notice.url as notice_url",
      "notice.published_on as notice_published_on",
    ])
    .where("p.deleted_at", "is", null);
}

function tableProgram(row: Awaited<ReturnType<ReturnType<typeof tableQuery>["execute"]>>[number]) {
  return {
    id: row.id,
    school: {
      name: row.school_name,
      short_names: row.school_short_names,
      tier: row.school_tier,
      logo: row.school_logo,
    },
    college: {
      id: row.college_id,
      name: row.college_name,
      region: row.college_region,
      directions: row.college_directions,
      tags: row.college_tags,
    },
    kind: row.kind,
    name: row.name,
    apply: row.apply,
    apply_start: row.apply_start ? unix(row.apply_start) : null,
    apply_deadline: row.apply_deadline ? unix(row.apply_deadline) : null,
    closes_at: unix(row.closes_at),
    subscribers: row.subscribers,
    disputed: row.disputed,
    notice: { url: row.notice_url, published_on: row.notice_published_on },
  };
}

// One cohort's programs for the table, by deadline, those the filters pick.
export async function listPrograms({ cohort, q, kind, closed }: ProgramFilters) {
  const query = tableQuery()
    .where("p.cohort", "=", cohort)
    .orderBy("p.apply_deadline", (order) => order.asc().nullsLast())
    .orderBy("p.id");
  const now = unix(new Date());
  const programs = (await query.execute())
    .map(tableProgram)
    .filter(
      (p) =>
        matchesSearch(p, q) &&
        (kind === undefined || p.kind === kind) &&
        (closed === undefined || (statusOf(p, now) === "closed") === closed),
    );
  return { programs };
}

// One cohort's programs to download (design §13), as the table orders them.
export async function exportPrograms(cohort: number) {
  const rows = await tableQuery()
    .select(fieldsOf("p").as("fields"))
    .where("p.cohort", "=", cohort)
    .orderBy("p.apply_deadline", (order) => order.asc().nullsLast())
    .orderBy("p.id")
    .execute();
  return {
    cohort,
    programs: rows.map((row) => ({ ...tableProgram(row), fields: inOrder(row.fields) })),
  };
}

// The table's columns, for a spreadsheet.
export function exportCsv(
  { programs }: Awaited<ReturnType<typeof exportPrograms>>,
  thisYear: number,
) {
  const rows = programs.map((p) => {
    const url = p.fields.find(({ field }) => field === "apply_url");
    return [
      p.school.name,
      p.college.name,
      KIND_LABELS[p.kind],
      p.name,
      formatApply(p.apply, thisYear),
      url ? formatValue(url.field, url.value, thisYear) : "",
      p.notice.url,
    ];
  });
  const header = ["学校", "学院", "类型", "名称", "报名时间", "报名入口", "原文链接"];
  // A byte order mark, so Excel reads it as UTF-8 (design §13).
  return `\uFEFF${[header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

// Quoted when it holds a separator; text from notices that a spreadsheet would take for a formula
// is kept as text.
function csvCell(text: string) {
  const cell = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
}

// These programs as the table lists them, for one's own lists such as one's subscriptions.
export async function programCards(ids: number[]) {
  if (ids.length === 0) return [];
  return (await tableQuery().where("p.id", "in", ids).execute()).map(tableProgram);
}

// The programs that notices at this address are of. People share it as they opened it: http for
// https, with a place on the page after a #, or with what WeChat adds.
export async function programsFrom(address: string) {
  const rows = await db
    .selectFrom("notices as n")
    .innerJoin("snapshots as sn", "sn.notice_id", "n.id")
    .innerJoin("program_versions as v", "v.snapshot_id", "sn.id")
    .select("v.program_id")
    .distinct()
    // Cheap, so only the few with the same path are compared closely.
    .where(sql`strpos(n.url, ${address.replace(/^https?:\/\/|[?#].*$/g, "")})`, ">", 0)
    .where(bareAddress(sql.ref("n.url")), "=", bareAddress(sql.val(address)))
    .execute();
  return inDeadlineOrder(await programCards(rows.map((row) => row.program_id)), (p) => p);
}

const NOT_THE_PAGE =
  "^https?://|#.*$|(?<=[?&])(?:from=(?:singlemessage|groupmessage|timeline)|isappinstalled=[01])(?:&|(?=#)|$)";

function bareAddress(address: RawBuilder<string>) {
  return sql<string>`regexp_replace(regexp_replace(${address}, ${NOT_THE_PAGE}, '', 'g'), '[?&]$', '')`;
}

// One's own lists' order: the open ones by deadline, then the closed ones, the latest to close
// first.
export function inDeadlineOrder<T>(
  items: T[],
  card: (item: T) => { id: number; closes_at: number },
) {
  const now = unix(new Date());
  const open = items.filter((item) => card(item).closes_at > now);
  const closed = items.filter((item) => card(item).closes_at <= now);
  return [
    ...open.toSorted((a, b) => card(a).closes_at - card(b).closes_at || card(a).id - card(b).id),
    ...closed.toSorted((a, b) => card(b).closes_at - card(a).closes_at || card(a).id - card(b).id),
  ];
}

type Field = ProgramFields[number];

// A program's fields, each with its evidence from the version it came from, one a person set none.
// `program` is the program's table in the query.
function fieldsOf(program: string) {
  return sql<Omit<Field, "label">[]>`(
    select coalesce(jsonb_agg(jsonb_build_object(
      'field', f.key,
      'value', f.part -> 'value',
      'evidence', coalesce(v.fields -> f.key -> 'evidence', '[]'),
      'confidence', v.fields -> f.key -> 'confidence',
      'version', case when v.id is not null then jsonb_build_object(
        'number', v.number,
        'snapshot_id', v.snapshot_id,
        'notice', jsonb_build_object('title', n.title, 'url', n.url)
      ) end
    )), '[]')
    from jsonb_each(${sql.ref(`${program}.fields`)}) as f (key, part)
    left join program_versions as v on v.id = (f.part ->> 'version_id')::integer
    left join snapshots as sn on sn.id = v.snapshot_id
    left join notices as n on n.id = sn.notice_id
  )`;
}

// By name, the other dates in order of time, worked out as the table's instants are.
function inOrder(fields: Omit<Field, "label">[]): Field[] {
  const named = fields.map(({ field, ...rest }) => ({ field, label: fieldLabel(field), ...rest }));
  const byTime = named.toSorted(
    (a, b) => earliest(a.value) - earliest(b.value) || a.label.localeCompare(b.label, "zh-CN"),
  );
  return inFieldOrder(byTime, ({ field }) => field);
}

function earliest(value: StoredValue) {
  const { start, end } = windowOf(value) ?? {};
  const time = start ?? end;
  return time ? startOf(time).getTime() : 0;
}

function notFound(): never {
  throw new AppError(404, "not_found", "项目不存在");
}

// Where a merged program's links lead (design §12.2). Asked only once the program isn't found:
// a merge marks it deleted and where it went in one go, so this sees both or neither.
async function mergedInto(id: number) {
  const row = await db
    .selectFrom("programs")
    .select("merged_into")
    .where("id", "=", id)
    .executeTakeFirst();
  if (!row || row.merged_into === null) notFound();
  return { merged_into: row.merged_into };
}

// A program's page (design §10): its fields with their evidence, and the original to check
// them against. A merged program has none of its own and leads to the one it went into.
export async function getProgram(id: number) {
  const row = await db
    .selectFrom("programs as p")
    .innerJoin("colleges as c", "c.id", "p.college_id")
    .innerJoin("schools as s", "s.id", "c.school_id")
    .innerJoinLateral(originalNotice, (join) => join.onTrue())
    .leftJoin("users as u", "u.id", "p.verified_by")
    .select([
      "p.id",
      "p.cohort",
      "p.name",
      "p.apply_start",
      "p.apply_deadline",
      "p.closes_at",
      "p.verified_at",
      sql<Kind>`p.kind`.as("kind"),
      fieldsOf("p").as("fields"),
      "s.name as school_name",
      "s.tier as school_tier",
      logoOf("s.id").as("school_logo"),
      "c.id as college_id",
      "c.name as college_name",
      "c.region as college_region",
      subscribersOf("p.id").as("subscribers"),
      disputedOf("p.id").as("disputed"),
      "u.display_name as verified_by",
      "notice.title as notice_title",
      "notice.url as notice_url",
      "notice.published_on as notice_published_on",
      "notice.removed_at as notice_removed_at",
    ])
    .where("p.id", "=", id)
    .where("p.deleted_at", "is", null)
    .executeTakeFirst();
  if (!row) return mergedInto(id);
  return {
    id: row.id,
    school: { name: row.school_name, tier: row.school_tier, logo: row.school_logo },
    college: { id: row.college_id, name: row.college_name, region: row.college_region },
    cohort: row.cohort,
    kind: row.kind,
    name: row.name,
    apply_start: row.apply_start ? unix(row.apply_start) : null,
    apply_deadline: row.apply_deadline ? unix(row.apply_deadline) : null,
    closes_at: unix(row.closes_at),
    subscribers: row.subscribers,
    disputed: row.disputed,
    verified:
      row.verified_at && row.verified_by
        ? { by: row.verified_by, at: unix(row.verified_at) }
        : null,
    notice: {
      title: row.notice_title,
      url: row.notice_url,
      published_on: row.notice_published_on,
      removed: row.notice_removed_at !== null,
    },
    fields: inOrder(row.fields),
  };
}

// How files of the pictures browsers show begin: PNG, JPEG, GIF, BMP and WebP, in hex. Sites often
// name them without an extension, so their type says nothing.
const PICTURES = "^(89504e470d0a1a0a|ffd8ff|47494638|424d|52494646.{8}57454250)";

// A snapshot's attachments, without the files themselves.
export function attachmentsOf(snapshot: string) {
  return sql<Attachment[]>`(
    select coalesce(jsonb_agg(jsonb_build_object(
      'position', a.position,
      'name', a.name,
      'content_type', a.content_type,
      'size', octet_length(a.data),
      'picture', coalesce(encode(substring(a.data from 1 for 12), 'hex') ~ ${PICTURES}, false),
      'failure', a.failure,
      'detail', a.detail
    ) order by a.position), '[]')
    from attachments as a
    where a.snapshot_id = ${sql.ref(snapshot)}
  )`;
}

// A program's versions, the latest first: the notice behind each and what it changed.
export async function listVersions(programId: number) {
  const rows = await db
    .selectFrom("program_versions as v")
    .innerJoin("programs as p", "p.id", "v.program_id")
    .innerJoin("snapshots as sn", "sn.id", "v.snapshot_id")
    .innerJoin("notices as n", "n.id", "sn.notice_id")
    .select([
      "v.number",
      sql<Role>`v.role`.as("role"),
      "v.changes",
      sql<Replaced[]>`v.replaced`.as("replaced"),
      "sn.id as snapshot_id",
      "sn.fetched_at",
      "n.title",
      "n.url",
      "n.published_on",
      "n.removed_at",
      attachmentsOf("sn.id").as("attachments"),
    ])
    .where("v.program_id", "=", programId)
    .where("p.deleted_at", "is", null)
    .orderBy("v.number", "desc")
    .execute();
  if (rows.length === 0) notFound();
  return {
    versions: rows.map((row) => ({
      number: row.number,
      role: row.role,
      changes: row.changes,
      replaced: row.replaced,
      notice: {
        title: row.title,
        url: row.url,
        published_on: row.published_on,
        removed: row.removed_at !== null,
      },
      snapshot: { id: row.snapshot_id, fetched_at: unix(row.fetched_at) },
      attachments: row.attachments,
    })),
  };
}

// A notice as it was fetched once, made safe to show (design §15).
export async function getSnapshot(id: number) {
  const row = await db
    .selectFrom("snapshots as sn")
    .innerJoin("notices as n", "n.id", "sn.notice_id")
    .select([
      "sn.id",
      "sn.fetched_at",
      "sn.html",
      "n.title",
      "n.url",
      "n.published_on",
      "n.removed_at",
      attachmentsOf("sn.id").as("attachments"),
    ])
    .where("sn.id", "=", id)
    .executeTakeFirst();
  if (!row) throw new AppError(404, "not_found", "快照不存在");
  return {
    id: row.id,
    fetched_at: unix(row.fetched_at),
    notice: {
      title: row.title,
      url: row.url,
      published_on: row.published_on,
      removed: row.removed_at !== null,
    },
    html: sanitizeSnapshot(row.html, row.url),
    attachments: row.attachments,
  };
}

const PIECE_BYTES = 256 * 1024;

export async function getAttachmentFile(snapshotId: number, position: number) {
  const attachment = db
    .selectFrom("attachments")
    .where("snapshot_id", "=", snapshotId)
    .where("position", "=", position);
  const row = await attachment
    .select(["name", "content_type", sql<number | null>`octet_length(data)`.as("size")])
    .executeTakeFirst();
  if (!row) throw new AppError(404, "not_found", "附件不存在");
  const { name, content_type, size } = row;
  if (size === null) throw new AppError(404, "not_uploaded", "未保存该附件的文件");
  // Read a piece at a time as the browser takes it: whole, a 10 MB file takes several times that
  // in memory, and a few at once more than the site has.
  const data = () => {
    let read = 0;
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const { piece } = await attachment
            .select(
              sql<Buffer | null>`substring(data from ${read + 1} for ${PIECE_BYTES})`.as("piece"),
            )
            .executeTakeFirstOrThrow();
          // Extracted again meanwhile, a notice's files can go: better cut off than end short.
          if (piece?.length !== Math.min(PIECE_BYTES, size - read)) {
            throw new Error("The file changed while it was being sent");
          }
          controller.enqueue(new Uint8Array(piece));
          read += piece.length;
          if (read === size) controller.close();
        },
      },
      { highWaterMark: 0 },
    );
  };
  return { name, content_type, size, data };
}

// What the table's data is as of. It changes only when a program is worked out anew, with what
// admins do (reviews, deleting programs, editing schools and colleges), each of which adds a row to
// a table that only grows, or with a subscription or a college's tag. Counted rather than the
// highest id: transactions can commit in another order than they took their ids. Subscriptions and
// tags come and go, so the latest one made counts too: making one makes a later one, taking one
// back lowers the count, and a merge, which moves subscriptions, is a review, as removing tags is.
export async function tableVersion() {
  const { rows } = await sql<{ version: string }>`
    select concat(
      (select sum(revision) from programs), '-',
      (select count(*) from audit_log), '-',
      (select count(*) from subscriptions), '-',
      (select floor(extract(epoch from max(created_at)) * 1000)::bigint from subscriptions), '-',
      (select count(*) from college_tag_votes), '-',
      (select floor(extract(epoch from max(created_at)) * 1000)::bigint from college_tag_votes), '-',
      (select count(*) from disputes), '-',
      (select count(*) from disputes where resolved_at is null)
    ) as version
  `.execute(db);
  return rows[0].version;
}
