import { expect, test } from "vitest";
import { readFilters, tableView } from "./program-table.ts";

const NOW = 1000;

function program(
  id: number,
  values: {
    deadline?: number | null;
    start?: number | null;
    kind?: "summer_camp" | "pre_recommendation";
    tier?: string;
    region?: string;
    directions?: string[];
    tags?: string[];
    school?: string;
    short?: string[];
    published?: string | null;
    subscribers?: number;
  } = {},
) {
  return {
    id,
    school: {
      name: values.school ?? "北辰大学",
      short_names: values.short ?? ["北辰"],
      tier: values.tier ?? null,
    },
    college: {
      name: "计算机学院",
      region: values.region ?? "北京",
      directions: values.directions ?? [],
      tags: values.tags ?? [],
    },
    kind: values.kind ?? "summer_camp",
    name: `项目${id}`,
    apply_start: values.start ?? null,
    apply_deadline: values.deadline === undefined ? 2000 : values.deadline,
    // Without a deadline, the cohort's recommendation is not over yet.
    closes_at: (values.deadline === undefined ? 2000 : values.deadline) ?? 5000,
    subscribers: values.subscribers ?? 0,
    notice: { published_on: values.published ?? null },
  };
}

function ids(params: string, programs: ReturnType<typeof program>[]) {
  return tableView(programs, readFilters(new URLSearchParams(params)), NOW).programs.map(
    (p) => p.id,
  );
}

test("by default the table leaves out what has closed, and keeps what gave no times", () => {
  const programs = [
    program(1, { deadline: 500 }),
    program(2, { start: 1500 }),
    program(3),
    program(4, { deadline: null }),
  ];
  expect(ids("", programs)).toEqual([2, 3, 4]);
  expect(ids("status=closed", programs)).toEqual([1]);
  expect(ids("status=upcoming", programs)).toEqual([2]);
  expect(ids("status=open", programs)).toEqual([3]);
  expect(ids("status=all", programs)).toEqual([1, 2, 3, 4]);
  expect(ids("status=nonsense", programs)).toEqual([2, 3, 4]);
});

test("a cohort all of which has closed shows all of it until a status is picked", () => {
  const programs = [program(1, { deadline: 500 }), program(2, { deadline: 600 })];
  const view = tableView(programs, readFilters(new URLSearchParams()), NOW);
  expect(view).toMatchObject({ status: "all", allClosed: true });
  expect(view.programs.map((p) => p.id)).toEqual([1, 2]);
  expect(ids("status=open", programs)).toEqual([]);
  expect(tableView([program(3)], readFilters(new URLSearchParams()), NOW).status).toBeNull();
});

test("a cohort with no programs yet keeps to what hasn't closed", () => {
  const view = tableView([], readFilters(new URLSearchParams()), NOW);
  expect(view).toMatchObject({ status: null, allClosed: false, cohortEmpty: true });
});

test("filters narrow down together; tiers and kinds take any of those ticked", () => {
  const programs = [
    program(1, { tier: "985", region: "上海", directions: ["计算机", "软件"] }),
    program(2, { tier: "211", kind: "pre_recommendation" }),
    program(3, { tier: "c9", region: "上海" }),
  ];
  expect(ids("tier=c9&tier=211", programs)).toEqual([2, 3]);
  expect(ids("tier=985&region=上海&direction=软件", programs)).toEqual([1]);
  expect(ids("kind=pre_recommendation", programs)).toEqual([2]);
  expect(ids("kind=summer_camp&kind=pre_recommendation&region=北京", programs)).toEqual([2]);
  expect(ids("region=北京&region=上海&direction=计算机&direction=人工智能", programs)).toEqual([1]);
});

test("colleges' tags narrow: each picked has to be there, and each counts among what is left", () => {
  const programs = [
    program(1, { tags: ["对双非友好", "有机试"] }),
    program(2, { tags: ["对双非友好"] }),
    program(3, { tags: ["有机试"] }),
    program(4),
  ];
  expect(ids("tag=对双非友好", programs)).toEqual([1, 2]);
  expect(ids("tag=对双非友好&tag=有机试", programs)).toEqual([1]);
  const view = tableView(programs, readFilters(new URLSearchParams("tag=对双非友好")), NOW);
  expect(view.counts.tag).toEqual({ 对双非友好: 2, 有机试: 1 });
  expect(view.tags).toEqual(["对双非友好", "有机试"]);
});

test("the tier 其他 picks the schools with no tier, alongside any others ticked", () => {
  const programs = [program(1, { tier: "985" }), program(2), program(3, { tier: "211" })];
  expect(ids("tier=other", programs)).toEqual([2]);
  expect(ids("tier=other&tier=985", programs)).toEqual([1, 2]);
});

test("each status choice counts what it would show under the other filters", () => {
  const programs = [
    program(1, { deadline: 500 }),
    program(2, { start: 1500 }),
    program(3),
    program(4, { deadline: null }),
    program(5, { kind: "pre_recommendation" }),
  ];
  const view = (params: string) =>
    tableView(programs, readFilters(new URLSearchParams(params)), NOW).counts.status;
  expect(view("status=closed")).toEqual({ "": 4, open: 2, upcoming: 1, closed: 1, all: 5 });
  expect(view("kind=summer_camp")).toEqual({ "": 3, open: 1, upcoming: 1, closed: 1, all: 4 });
});

test("each choice of the other filters counts what it would show under the rest", () => {
  const programs = [
    program(1, { region: "上海", directions: ["计算机", "软件"], tier: "985" }),
    program(2, { region: "上海", directions: ["计算机"], kind: "pre_recommendation" }),
    program(3, { directions: ["软件"], tier: "985" }),
    program(4, { deadline: 500, tier: "985" }),
  ];
  const { counts } = tableView(
    programs,
    readFilters(new URLSearchParams("region=上海&tier=985")),
    NOW,
  );
  // A filter's own choices leave it out, so picking one more region shows what it would add.
  expect(counts.region).toEqual({ 上海: 1, 北京: 1 });
  expect(counts.tier).toEqual({ 985: 1, other: 1 });
  // A program counts once for each of its directions; what has closed is left out by default.
  expect(counts.direction).toEqual({ 计算机: 1, 软件: 1 });
  expect(counts.kind).toEqual({ summer_camp: 1 });
});

test("search looks through the school, any of its short names, the college and the program", () => {
  const programs = [
    program(1, { school: "北京邮电大学", short: ["北邮", "BUPT"] }),
    program(2),
    program(3),
  ];
  expect(ids("q=北邮", programs)).toEqual([1]);
  expect(ids("q=bupt", programs)).toEqual([1]);
  expect(ids("q=北辰", programs)).toEqual([2, 3]);
  expect(ids("q=计算机学院", programs)).toEqual([1, 2, 3]);
  expect(ids("q=+项目2+", programs)).toEqual([2]);
});

test("sorting by publication puts the newest first and undated ones last", () => {
  const programs = [
    program(1, { published: "2026-05-01" }),
    program(2, { published: null }),
    program(3, { published: "2026-06-01" }),
  ];
  expect(ids("sort=published", programs)).toEqual([3, 1, 2]);
  expect(ids("", programs)).toEqual([1, 2, 3]);
});

test("sorting by subscribers puts the most first, and those with as many by deadline", () => {
  // As the API gives them, by deadline.
  const programs = [
    program(3, { deadline: 1500, subscribers: 2 }),
    program(1, { deadline: 1600, subscribers: 5 }),
    program(2, { deadline: 1700, subscribers: 2 }),
  ];
  expect(ids("sort=subscribers", programs)).toEqual([1, 3, 2]);
});

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

test("pages hold the chosen number of rows, and a page past the end shows the last", () => {
  const programs = Array.from({ length: 45 }, (_, i) => program(i + 1));
  const view = (params: string) =>
    tableView(programs, readFilters(new URLSearchParams(params)), NOW);
  expect(view("").programs).toHaveLength(24);
  expect(view("page=2")).toMatchObject({ total: 45, page: 2 });
  expect(view("page=2").programs.map((p) => p.id)).toEqual(range(25, 45));
  expect(view("page=9").page).toBe(2);
  expect(view("per_page=48").programs).toHaveLength(45);
  // The API's sizes leave a gap in the last row of cards.
  expect(view("per_page=20").programs).toHaveLength(24);
});

test("the region and direction choices come from the whole cohort, not just what matched", () => {
  const programs = [
    program(1, { region: "上海", directions: ["软件"] }),
    program(2, { region: "北京", directions: ["计算机", "软件"], deadline: 500 }),
  ];
  const view = tableView(programs, readFilters(new URLSearchParams()), NOW);
  expect(view.programs.map((p) => p.id)).toEqual([1]);
  expect(view.regions).toEqual(["北京", "上海"]);
  expect(view.directions).toEqual(["计算机", "软件"]);
});
