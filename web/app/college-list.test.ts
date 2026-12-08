import { expect, test } from "vitest";
import { collegeView, withSchoolOpen } from "./college-list.ts";

// Tags as how many put each on.
function college(
  name: string,
  region: string,
  directions: string[] = [],
  tags: Record<string, number> = {},
) {
  return {
    name,
    region,
    directions,
    tags: Object.entries(tags).map(([tag, count]) => ({
      name: tag,
      color: "gray" as const,
      count,
    })),
  };
}

// 北辰 lists a college elsewhere first; 安和 comes first by name but its region comes later.
const SCHOOLS = [
  {
    name: "北辰大学",
    short_names: ["北辰", "BCU"],
    tier: "985",
    colleges: [
      college("深圳研究院", "广东", ["软件"], { 有机试: 3, 看重竞赛: 2 }),
      college("计算机学院", "北京", ["计算机"], { 对双非友好: 4, 有机试: 3 }),
    ],
  },
  {
    name: "安和大学",
    short_names: [],
    tier: null,
    colleges: [college("计算机学院", "福建", ["计算机", "软件"]), college("数学学院", "福建")],
  },
];

function view(params: string) {
  return collegeView(SCHOOLS, new URLSearchParams(params));
}

function names(params: string) {
  return view(params).schools.map((school) => [school.name, school.colleges.map((c) => c.name)]);
}

test("a search for a school keeps its colleges; one for a college keeps those it names", () => {
  expect(names("q=bcu")).toEqual([["北辰大学", ["深圳研究院", "计算机学院"]]]);
  expect(names("q=数学")).toEqual([["安和大学", ["数学学院"]]]);
  expect(view("q=bcu").schools[0]).not.toHaveProperty("short_names");
});

test("filters take any of their picks and narrow down together", () => {
  expect(names("region=北京&region=福建&direction=计算机")).toEqual([
    ["安和大学", ["计算机学院"]],
    ["北辰大学", ["计算机学院"]],
  ]);
  expect(names("tier=other&direction=软件")).toEqual([["安和大学", ["计算机学院"]]]);
});

test("tags narrow: a college has to have each picked; each counts among what is left", () => {
  expect(names("tag=有机试")).toEqual([["北辰大学", ["深圳研究院", "计算机学院"]]]);
  expect(names("tag=有机试&tag=对双非友好")).toEqual([["北辰大学", ["计算机学院"]]]);
  expect(view("tag=有机试").counts.tag).toEqual({ 有机试: 2, 对双非友好: 1 });
});

test("a tag too few put on is shown but doesn't filter", () => {
  expect(names("tag=看重竞赛")).toEqual([]);
  expect(view("").tags).toEqual(["对双非友好", "有机试"]);
});

test("each choice counts what it would show under the other filters", () => {
  const { counts } = view("region=福建&tier=985");
  // Tiers count schools, regions and directions colleges.
  expect(counts.tier).toEqual({ other: 1 });
  expect(counts.region).toEqual({ 广东: 1, 北京: 1 });
  expect(counts.direction).toEqual({});
});

test("by region, a school sorts by the first of its regions in pinyin order", () => {
  expect(names("sort=region").map(([name]) => name)).toEqual(["北辰大学", "安和大学"]);
});

test("the whole matching list stays together without pagination", () => {
  const schools = Array.from({ length: 21 }, (_, i) => ({
    name: `学校${i}`,
    short_names: [],
    tier: null,
    colleges: [college("计算机学院", "北京")],
  }));
  expect(collegeView(schools, new URLSearchParams()).schools).toHaveLength(21);
});

test("only a search or college filters expand all mobile school panels", () => {
  expect(view("q=人工智能").expandAll).toBe(true);
  expect(view("direction=计算机").expandAll).toBe(true);
  expect(view("tag=对双非友好").expandAll).toBe(true);
  expect(view("tier=985&region=北京&sort=tier").expandAll).toBe(false);
  expect(view("q=%20").expandAll).toBe(false);
});

test("repeated open parameters restore individual schools without changing the filters", () => {
  const restored = view("region=北京&open=12&open=5&open=12");
  expect(restored.expandAll).toBe(false);
  expect(restored.openSchools).toEqual(new Set(["12", "5"]));
  expect(restored.schools).toEqual(view("region=北京").schools);
  expect(view("").openSchools.size).toBe(0);
});

test("opening or closing one school preserves other open schools and filters", () => {
  const params = new URLSearchParams("tier=985&open=12&region=北京&open=5&open=12");
  const closed = withSchoolOpen(params, 12, false);
  expect([...closed]).toEqual([
    ["tier", "985"],
    ["region", "北京"],
    ["open", "5"],
  ]);
  const opened = withSchoolOpen(closed, 12, true);
  expect(opened.getAll("open")).toEqual(["5", "12"]);
  expect(params.getAll("open")).toEqual(["12", "5", "12"]);
});
