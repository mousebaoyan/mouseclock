import { sql } from "kysely";
import { db } from "../../platform/db.ts";
import type { z } from "zod";
import type { ExpectedQuery, Kind, TimeValue } from "./schemas.ts";
import { logoOf } from "../schools/service.ts";
import { beijingDay, deadlineDay } from "./time.ts";

// The table lists this many, the earliest from a week ago on (design §9.5).
const UPCOMING = 10;
const UPCOMING_FROM_DAYS = 7;

type Third = Extract<TimeValue, { month: string }>;

// The third of the month a day falls in, a year on.
function aYearOn(day: string): Third {
  const [year, month, date] = day.split("-").map(Number);
  const part = date <= 10 ? "early" : date <= 20 ? "mid" : "late";
  return { month: `${year + 1}-${String(month).padStart(2, "0")}`, part };
}

function deadlineAYearOn(value: TimeValue): Third {
  if (!("month" in value)) return aYearOn(deadlineDay(value));
  const [year, month] = value.month.split("-");
  return { ...value, month: `${Number(year) + 1}-${month}` };
}

// The programs of `cohort` not out yet (design §9.5), each from the earliest call of the cohort
// before for its college and kind: a college's or a school's all, or else the earliest from a week
// before `now` on. Colleges no source is crawled for are left out, as what they put out next would
// never show.
export async function expectedNotices(
  { cohort, college, school }: z.infer<typeof ExpectedQuery>,
  now: Date,
) {
  let previous = db
    .selectFrom("programs as p")
    .innerJoin("program_versions as v", "v.program_id", "p.id")
    .innerJoin("snapshots as sn", "sn.id", "v.snapshot_id")
    .innerJoin("notices as n", "n.id", "sn.notice_id")
    .select([
      "p.id",
      "p.college_id",
      sql<Kind>`p.kind`.as("kind"),
      sql<string>`n.published_on`.as("published_on"),
    ])
    .where("p.deleted_at", "is", null)
    .where("p.cohort", "=", cohort - 1)
    .where("v.role", "=", "call")
    .where("n.published_on", "is not", null)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("programs as q")
            .whereRef("q.college_id", "=", "p.college_id")
            .whereRef("q.kind", "=", "p.kind")
            .where("q.cohort", "=", cohort)
            .where("q.deleted_at", "is", null),
        ),
      ),
    )
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("sources as src")
          .whereRef("src.college_id", "=", "p.college_id")
          .where("src.unavailable_reason", "is", null),
      ),
    )
    .distinctOn(["p.college_id", "p.kind"])
    .orderBy("p.college_id")
    .orderBy("p.kind")
    .orderBy("n.published_on")
    .orderBy("p.id");
  if (college !== undefined) previous = previous.where("p.college_id", "=", college);

  let query = db
    .selectFrom(previous.as("e"))
    .innerJoin("programs as p", "p.id", "e.id")
    .innerJoin("colleges as c", "c.id", "e.college_id")
    .innerJoin("schools as s", "s.id", "c.school_id")
    .select([
      "e.id",
      "e.kind",
      "e.published_on",
      sql<TimeValue | null>`p.fields -> 'apply:end' -> 'value'`.as("deadline"),
      "c.id as college_id",
      "c.name as college_name",
      "s.name as school_name",
      logoOf("s.id").as("school_logo"),
    ])
    .orderBy("e.published_on")
    .orderBy("e.id");
  if (school !== undefined) query = query.where("s.id", "=", school);
  if (college === undefined && school === undefined) {
    const from = beijingDay(new Date(now.getTime() - UPCOMING_FROM_DAYS * 86_400_000));
    query = query
      .where("e.published_on", ">=", sql<string>`(${from}::date - interval '1 year')::date`)
      .limit(UPCOMING);
  }
  return (await query.execute()).map((row) => ({
    college: {
      id: row.college_id,
      name: row.college_name,
      school: { name: row.school_name, logo: row.school_logo },
    },
    kind: row.kind,
    published: aYearOn(row.published_on),
    deadline: row.deadline && deadlineAYearOn(row.deadline),
    previous: { id: row.id, published_on: row.published_on, deadline: row.deadline },
  }));
}
