import type { z } from "@hono/zod-openapi";
import type { ShownTags } from "../server/modules/programs/schemas.ts";
import { TAG_THRESHOLD } from "../server/modules/programs/tag-rules.ts";
import { allOf, anyOf, choices, tally } from "./facets.ts";

// The whole directory is small; search and filters work locally, without splitting schools
// across pages. The loader supplies initials so the pinyin dictionary stays on the server.

type School = {
  name: string;
  initial: string;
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

const collator = new Intl.Collator("zh-CN");

// Where a school's colleges are, in pinyin order: a campus or institute can be elsewhere.
export function regionsOf(school: Pick<School, "colleges">) {
  return choices(school.colleges.map((college) => college.region));
}

export function collegeView<S extends School>(schools: S[], params: URLSearchParams) {
  const q = params.get("q")?.trim().toLowerCase() ?? "";
  const tiers = params.getAll("tier");
  const regions = params.getAll("region");
  const directions = params.getAll("direction");
  const tags = params.getAll("tag");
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
      (a.initial === b.initial
        ? 0
        : a.initial === "#"
          ? 1
          : b.initial === "#"
            ? -1
            : a.initial.localeCompare(b.initial)) || collator.compare(a.name, b.name),
  );
  const groups: { initial: string; schools: typeof matched }[] = [];
  for (const school of matched) {
    const last = groups.at(-1);
    if (last?.initial === school.initial) last.schools.push(school);
    else groups.push({ initial: school.initial, schools: [school] });
  }
  const all = schools.flatMap((school) => school.colleges);
  return {
    schools: matched,
    groups,
    total: matched.length,
    colleges: matched.reduce((sum, school) => sum + school.colleges.length, 0),
    filters: { q: params.get("q") ?? "", tiers, regions, directions, tags },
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
