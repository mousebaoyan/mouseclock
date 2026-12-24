import { sql, type Transaction } from "kysely";
import type { z } from "zod";
import type { DB } from "../../../db/types.ts";
import type { Actor } from "../../platform/access.ts";
import { recordAudit } from "../../platform/audit.ts";
import { db, explainConflict, pageOf } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { shownTagsOf } from "./college-tags.ts";
import type { LogoType } from "./logo-files.ts";
import type {
  CollegeInput,
  CollegePatch,
  CollegeQuery,
  PublicSchool,
  SchoolInput,
  SchoolPatch,
} from "./schemas.ts";
import type { PageQuery } from "../../platform/http.ts";

// Keep constraint failures useful even if two admins save the same name concurrently.
async function write<T>(operation: (trx: Transaction<DB>) => Promise<T>) {
  try {
    return await db.transaction().execute(operation);
  } catch (error) {
    throw explainConflict(error, {
      schools_name_key: [409, "duplicate", "已有同名的学校"],
      colleges_school_id_name_key: [409, "duplicate", "这所学校已有同名的学院"],
      school_logos_school_id_fkey: [404, "not_found", "学校不存在"],
      colleges_school_id_fkey: [404, "not_found", "所属学校不存在"],
    });
  }
}

// The address of the emblem of the school `school` refers to, or null without one. When the emblem
// last changed is in it, so browsers keep the emblem until it changes.
export function logoOf(school: string) {
  return sql<
    string | null
  >`(SELECT '/api/v1/schools/' || school_id || '/logo?v=' || floor(extract(epoch FROM updated_at) * 1000)::bigint FROM school_logos WHERE school_id = ${sql.ref(school)})`;
}

// A school as admins see it, from a query on `schools`.
const SCHOOL = ["id", "name", "short_names", "tier", logoOf("schools.id").as("logo")] as const;

// Whether the school's name or one of its short names has `q` in it.
export function schoolNamed(q: string) {
  const pattern = `%${q}%`;
  return sql<boolean>`(schools.name ILIKE ${pattern} OR EXISTS (SELECT FROM unnest(schools.short_names) AS short_name WHERE short_name ILIKE ${pattern}))`;
}

export async function getLogo(schoolId: number) {
  const row = await db
    .selectFrom("school_logos")
    .select(["content_type", "data"])
    .where("school_id", "=", schoolId)
    .executeTakeFirst();
  if (!row) throw new AppError(404, "not_found", "该学校暂无校徽");
  return row;
}

export async function setLogo(
  actor: Actor,
  schoolId: number,
  logo: { content_type: LogoType; data: Buffer },
) {
  await write(async (trx) => {
    await trx
      .insertInto("school_logos")
      .values({ school_id: schoolId, ...logo })
      .onConflict((conflict) =>
        conflict.column("school_id").doUpdateSet({ ...logo, updated_at: new Date() }),
      )
      .execute();
    await recordAudit(trx, {
      user_id: actor.user_id,
      action: "update",
      target_type: "school",
      target_id: schoolId,
      detail: { via: actor.via, logo: logo.content_type },
    });
  });
}

export async function removeLogo(actor: Actor, schoolId: number) {
  await write(async (trx) => {
    const result = await trx
      .deleteFrom("school_logos")
      .where("school_id", "=", schoolId)
      .executeTakeFirst();
    if (result.numDeletedRows === 0n) throw new AppError(404, "not_found", "该学校暂无校徽");
    await recordAudit(trx, {
      user_id: actor.user_id,
      action: "update",
      target_type: "school",
      target_id: schoolId,
      detail: { via: actor.via, logo: null },
    });
  });
}

export async function listSchools({ q, ...paging }: z.infer<typeof PageQuery>) {
  let query = db.selectFrom("schools").select(SCHOOL);
  if (q) query = query.where(schoolNamed(q));
  return pageOf(query.orderBy("id"), paging);
}

export async function getSchool(id: number) {
  const row = await db.selectFrom("schools").select(SCHOOL).where("id", "=", id).executeTakeFirst();
  if (!row) throw new AppError(404, "not_found", "学校不存在");
  return row;
}

export async function createSchool(actor: Actor, values: z.infer<typeof SchoolInput>) {
  return write(async (trx) => {
    const row = await trx
      .insertInto("schools")
      .values(values)
      .returning(SCHOOL)
      .executeTakeFirstOrThrow();
    await recordAudit(trx, {
      user_id: actor.user_id,
      action: "create",
      target_type: "school",
      target_id: row.id,
      detail: { via: actor.via, before: null, after: row },
    });
    return row;
  });
}

export async function updateSchool(actor: Actor, id: number, values: z.infer<typeof SchoolPatch>) {
  return write(async (trx) => {
    const before = await trx
      .selectFrom("schools")
      .select(SCHOOL)
      .where("id", "=", id)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw new AppError(404, "not_found", "学校不存在");
    const after = await trx
      .updateTable("schools")
      .set(values)
      .where("id", "=", id)
      .returning(SCHOOL)
      .executeTakeFirstOrThrow();
    await recordAudit(trx, {
      user_id: actor.user_id,
      action: "update",
      target_type: "school",
      target_id: id,
      detail: { via: actor.via, before, after },
    });
    return after;
  });
}

export async function listColleges({ q, school_id, ...paging }: z.infer<typeof CollegeQuery>) {
  let query = db
    .selectFrom("colleges")
    .innerJoin("schools", "schools.id", "colleges.school_id")
    .select([
      "colleges.id",
      "school_id",
      "schools.name as school_name",
      "colleges.name",
      "kind",
      "region",
      "directions",
    ]);
  if (school_id !== undefined) query = query.where("school_id", "=", school_id);
  if (q)
    query = query.where((eb) => eb.or([eb("colleges.name", "ilike", `%${q}%`), schoolNamed(q)]));
  return pageOf(query.orderBy("colleges.id"), paging);
}

export async function getCollege(id: number) {
  const row = await db
    .selectFrom("colleges")
    .innerJoin("schools", "schools.id", "colleges.school_id")
    .select([
      "colleges.id",
      "school_id",
      "schools.name as school_name",
      "colleges.name",
      "kind",
      "region",
      "directions",
    ])
    .where("colleges.id", "=", id)
    .executeTakeFirst();
  if (!row) throw new AppError(404, "not_found", "学院不存在");
  return row;
}

export async function listPublicColleges() {
  const rows = await db
    .selectFrom("colleges")
    .innerJoin("schools", "schools.id", "colleges.school_id")
    .select([
      "schools.id as school_id",
      "schools.name as school_name",
      "schools.short_names as school_short_names",
      "schools.tier as school_tier",
      logoOf("schools.id").as("school_logo"),
      "colleges.id",
      "colleges.name",
      "colleges.kind",
      "colleges.region",
      "colleges.directions",
      shownTagsOf("colleges.id").as("tags"),
    ])
    .orderBy("schools.name")
    .orderBy("colleges.name")
    .orderBy("colleges.id")
    .execute();

  const schools = new Map<number, z.infer<typeof PublicSchool>>();
  for (const row of rows) {
    let school = schools.get(row.school_id);
    if (!school) {
      school = {
        id: row.school_id,
        name: row.school_name,
        short_names: row.school_short_names,
        tier: row.school_tier,
        logo: row.school_logo,
        colleges: [],
      };
      schools.set(row.school_id, school);
    }
    school.colleges.push({
      id: row.id,
      name: row.name,
      kind: row.kind,
      region: row.region,
      directions: row.directions,
      tags: row.tags,
    });
  }
  return { schools: [...schools.values()] };
}

export async function createCollege(actor: Actor, values: z.infer<typeof CollegeInput>) {
  return write(async (trx) => {
    const row = await trx
      .insertInto("colleges")
      .values(values)
      .returning(["id", "school_id", "name", "kind", "region", "directions"])
      .executeTakeFirstOrThrow();
    await recordAudit(trx, {
      user_id: actor.user_id,
      action: "create",
      target_type: "college",
      target_id: row.id,
      detail: { via: actor.via, before: null, after: row },
    });
    return row.id;
  });
}

export async function updateCollege(
  actor: Actor,
  id: number,
  values: z.infer<typeof CollegePatch>,
) {
  return write(async (trx) => {
    const before = await trx
      .selectFrom("colleges")
      .select(["id", "school_id", "name", "kind", "region", "directions"])
      .where("id", "=", id)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw new AppError(404, "not_found", "学院不存在");
    const after = await trx
      .updateTable("colleges")
      .set(values)
      .where("id", "=", id)
      .returning(["id", "school_id", "name", "kind", "region", "directions"])
      .executeTakeFirstOrThrow();
    await recordAudit(trx, {
      user_id: actor.user_id,
      action: "update",
      target_type: "college",
      target_id: id,
      detail: { via: actor.via, before, after },
    });
    return id;
  });
}
