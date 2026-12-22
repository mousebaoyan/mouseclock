import { z } from "@hono/zod-openapi";
import { Int, named, PageQuery, param, UnixSeconds } from "../../platform/http.ts";
import { TAG_COLORS, TAG_THRESHOLD } from "./tag-rules.ts";

export const CollegeQuery = PageQuery.extend({ school_id: param(Int.positive()).optional() });
// Lists count each item once: the filters count a college once for each of its directions.
const unique = (items: string[]) => new Set(items).size === items.length;
// What admins fill in, named for validation messages (named in platform/http.ts).
export const SchoolInput = z.strictObject({
  name: z.string(named("学校名称")).trim().min(1).max(200),
  short_names: z
    .array(z.string(named("简称")).trim().min(1).max(100), named("简称"))
    .max(20)
    .refine(unique, "简称有重复"),
  tier: z.enum(["c9", "985", "211", "double_first_class"], named("层次")).nullable(),
});
export const CollegeInput = z.strictObject({
  school_id: Int.positive(),
  name: z.string(named("学院名称")).trim().min(1).max(200),
  kind: z.enum(["college", "institute", "graduate_school"], named("学院类型")),
  region: z.string(named("地区")).trim().min(1).max(100),
  directions: z
    .array(z.string(named("方向")).trim().min(1).max(100), named("方向"))
    .max(30)
    .refine(unique, "方向有重复"),
});
const hasFields = (value: object) => Object.keys(value).length > 0;
export const SchoolPatch = SchoolInput.partial().refine(hasFields, "请填写要修改的字段");
export const CollegePatch = CollegeInput.partial().refine(hasFields, "请填写要修改的字段");

export const Logo = z.string().nullable().openapi({ description: "校徽的地址，没有为空" });
export const School = z.object({
  id: Int,
  name: z.string(),
  short_names: z.array(z.string()),
  tier: z.string().nullable(),
  logo: Logo,
});
export const College = z.object({
  id: Int,
  school_id: Int,
  school_name: z.string(),
  name: z.string(),
  kind: z.string(),
  region: z.string(),
  directions: z.array(z.string()),
});
// What members make of a college (design §9.3), from the admins' presets.
export const TagColor = z.enum(TAG_COLORS, named("颜色")).openapi("TagColor");
export const TagInput = z
  .strictObject({
    name: z.string(named("标签名")).trim().min(1).max(20),
    description: z.string(named("说明")).trim().min(1).max(200),
    color: TagColor,
  })
  .openapi("TagInput");
export const TagPatch = TagInput.extend({
  sort: Int.min(1).openapi({ description: "排第几，从 1 起；别的往后挪" }),
})
  .partial()
  .refine((value) => Object.keys(value).length > 0, "请填写要修改的字段")
  .openapi("TagPatch");
export const CollegeTag = z
  .object({ id: Int, name: z.string(), description: z.string(), color: TagColor, sort: Int })
  .openapi("CollegeTag");
export const AdminTag = CollegeTag.extend({
  voters: Int.openapi({ description: "在各学院贴过它的有几个人，删除前提示用" }),
}).openapi("AdminTag");
// A preset on a college's page: how many put it on, and whether oneself did.
export const CollegeTagCount = CollegeTag.omit({ sort: true })
  .extend({ count: Int, mine: z.boolean() })
  .openapi("CollegeTagCount");
export const ShownTags = z
  .array(z.object({ name: z.string(), color: TagColor, count: Int }))
  .openapi({
    description: `有人贴的学院标签和人数，按预设的顺序；${TAG_THRESHOLD} 人以上贴的才算学院的标签，能用来筛选`,
  });
export const TagVote = z
  .object({
    id: Int,
    user: z.object({ id: Int, display_name: z.string(), avatar_url: z.string().nullable() }),
    created_at: UnixSeconds,
  })
  .openapi("TagVote");

// 院校清单: every college under its school.
export const PublicCollege = z.object({
  id: Int,
  name: z.string(),
  kind: z.string(),
  region: z.string(),
  directions: z.array(z.string()),
  tags: ShownTags,
});
export const PublicSchool = z.object({
  id: Int,
  name: z.string(),
  short_names: z.array(z.string()).openapi({ description: "简称，只用来搜索" }),
  tier: z.string().nullable(),
  logo: Logo,
  colleges: z.array(PublicCollege),
});
export const PublicCollegeList = z.object({ schools: z.array(PublicSchool) });
