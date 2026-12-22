import { sql } from "kysely";
import type { z } from "zod";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { unix } from "../../platform/http.ts";
import { collegeTagCounts } from "../schools/college-tags.ts";
import { logoOf } from "../schools/service.ts";
import type { CollegeCohort, Kind } from "./schemas.ts";
import { applyOf } from "./service.ts";

// A college's page as `userId`, who views it or null for a guest, sees it: whether they follow it
// and which tags they put on.
export async function getCollegePage(id: number, userId: number | null) {
  const college = await db
    .selectFrom("colleges")
    .innerJoin("schools", "schools.id", "colleges.school_id")
    .select([
      "colleges.id",
      "colleges.name",
      "colleges.kind",
      "colleges.region",
      "colleges.directions",
      "schools.id as school_id",
      "schools.name as school_name",
      "schools.tier as school_tier",
      logoOf("schools.id").as("school_logo"),
      (eb) =>
        eb
          .selectFrom("follows")
          .select((f) => f.fn.countAll<number>().as("count"))
          .whereRef("follows.college_id", "=", "colleges.id")
          .as("followers"),
      sql<boolean>`exists (
        select from follows where college_id = colleges.id and user_id = ${userId}
      )`.as("following"),
    ])
    .where("colleges.id", "=", id)
    .executeTakeFirst();
  if (!college) throw new AppError(404, "not_found", "学院不存在");

  const [tagCounts, sources, programs] = await Promise.all([
    collegeTagCounts(id, userId),
    db
      .selectFrom("sources")
      .select(["id", "url", "section", "unavailable_reason"])
      .where("college_id", "=", id)
      .orderBy("id")
      .execute(),
    db
      .selectFrom("programs")
      .select(["id", "cohort", "name", "apply_start", "apply_deadline", "closes_at"])
      .select(sql<Kind>`programs.kind`.as("kind"))
      .select(applyOf("programs.fields").as("apply"))
      .where("college_id", "=", id)
      .where("deleted_at", "is", null)
      .orderBy("cohort", "desc")
      .orderBy("apply_deadline", (order) => order.asc().nullsLast())
      .orderBy("id")
      .execute(),
  ]);
  const grouped = new Map<number, z.infer<typeof CollegeCohort>["programs"]>();
  for (const { cohort, apply_start, apply_deadline, closes_at, ...program } of programs) {
    const current = grouped.get(cohort) ?? [];
    current.push({
      ...program,
      apply_start: apply_start ? unix(apply_start) : null,
      apply_deadline: apply_deadline ? unix(apply_deadline) : null,
      closes_at: unix(closes_at),
    });
    grouped.set(cohort, current);
  }

  return {
    id: college.id,
    school: {
      id: college.school_id,
      name: college.school_name,
      tier: college.school_tier,
      logo: college.school_logo,
    },
    name: college.name,
    kind: college.kind,
    region: college.region,
    directions: college.directions,
    // From the same counts, so the two agree.
    tags: tagCounts
      .filter((tag) => tag.count > 0)
      .map(({ name, color, count }) => ({ name, color, count })),
    tag_counts: tagCounts,
    followers: college.followers ?? 0,
    following: college.following,
    sources,
    programs: [...grouped].map(([cohort, cohortPrograms]) => ({
      cohort,
      programs: cohortPrograms,
    })),
  };
}
