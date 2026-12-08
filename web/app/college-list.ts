import type { z } from "@hono/zod-openapi";
import type { ShownTags } from "../server/modules/programs/schemas.ts";
import { TAG_THRESHOLD } from "../server/modules/programs/tag-rules.ts";
import { allOf, anyOf, choices, tally } from "./facets.ts";
import { TIERS } from "./tiers.ts";

// 院校清单's search, filters and sorting (design §10), read from the address. The whole list is
// small, so the page works them out from all of it without splitting schools across pages.

type School = {
  name: string;
  short_names: string[];
  tier: string | null;
  colleges: {
    name: string;
    region: string;
    directions: string[];
    tags: z.infer<typeof ShownTags>;
  }[];
};

// Only the tags that count filter (design §9.3); the rest are only shown.
function counted(college: School["colleges"][number]) {
  return college.tags.filter((tag) => tag.count >= TAG_THRESHOLD).map((tag) => tag.name);
}

export const SORTS = [
  { value: "", label: "按学校名称" },
  { value: "tier", label: "按院校层次" },
  { value: "region", label: "按所在地区" },
];

const collator = new Intl.Collator("zh-CN");

// A school's place among the tiers, highest first; schools with none come last.
function rank(school: Pick<School, "tier">) {
  const at = TIERS.findIndex((tier) => tier.value === school.tier);
  return at === -1 ? TIERS.length : at;
}

// Where a school's colleges are, in pinyin order: a campus or institute can be elsewhere.
export function regionsOf(school: Pick<School, "colleges">) {
  return choices(school.colleges.map((college) => college.region));
}

// Replace just this school's open parameter, including on older QQ browser engines.
export function withSchoolOpen(params: URLSearchParams, schoolId: number, open: boolean) {
  const id = String(schoolId);
  const next = new URLSearchParams(
    [...params].filter(([key, value]) => key !== "open" || value !== id),
  );
  if (open) next.append("open", id);
  return next;
}

export function collegeView<S extends School>(schools: S[], params: URLSearchParams) {
  const q = params.get("q")?.trim().toLowerCase() ?? "";
  const tiers = params.getAll("tier");
  const regions = params.getAll("region");
  const directions = params.getAll("direction");
  const tags = params.getAll("tag");
  const sort = SORTS.find((item) => item.value === params.get("sort"))?.value ?? "";
  // The schools, each with its colleges, that every filter but `skip` lets through. The short
  // names are only for search, and stay here.
  const narrowed = (skip?: "tier" | "region" | "direction") =>
    schools
      .filter((school) => skip === "tier" || anyOf(tiers, [school.tier ?? "other"]))
      .map(({ short_names, ...school }) => {
        const named = [school.name, ...short_names].some((text) => text.toLowerCase().includes(q));
        // A search for a school keeps all its colleges; one for a college keeps those it names.
        const colleges = school.colleges.filter(
          (college) =>
            (skip === "region" || anyOf(regions, [college.region])) &&
            (skip === "direction" || anyOf(directions, college.directions)) &&
            allOf(tags, counted(college)) &&
            (named || college.name.toLowerCase().includes(q)),
        );
        return { ...school, colleges };
      })
      .filter((school) => school.colleges.length > 0);
  const matched = narrowed();
  matched.sort(
    (a, b) =>
      (sort === "tier" ? rank(a) - rank(b) : 0) ||
      (sort === "region" ? collator.compare(regionsOf(a)[0], regionsOf(b)[0]) : 0) ||
      collator.compare(a.name, b.name),
  );
  const all = schools.flatMap((school) => school.colleges);
  return {
    schools: matched,
    total: matched.length,
    colleges: matched.reduce((sum, school) => sum + school.colleges.length, 0),
    filters: { q: params.get("q") ?? "", tiers, regions, directions, tags, sort },
    expandAll: q !== "" || directions.length > 0 || tags.length > 0,
    openSchools: new Set(params.getAll("open")),
    // A tier counts schools, a region or direction colleges: what each belongs to.
    counts: {
      tier: tally(narrowed("tier").map((school) => school.tier ?? "other")),
      region: tally(narrowed("region").flatMap((school) => school.colleges.map((c) => c.region))),
      direction: tally(
        narrowed("direction").flatMap((school) => school.colleges.flatMap((c) => c.directions)),
      ),
      // Picking a tag narrows, so each counts among what the picked ones leave.
      tag: tally(matched.flatMap((school) => school.colleges.flatMap(counted))),
    },
    regions: choices(all.map((college) => college.region)),
    directions: choices(all.flatMap((college) => college.directions)),
    tags: choices(all.flatMap(counted)),
  };
}
