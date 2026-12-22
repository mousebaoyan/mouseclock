import { expect, test } from "vitest";
import { correctionOf, editChanges, fieldValue, FormError } from "./program-edit.server.ts";

function form(...inputs: [string, string][]) {
  const data = new FormData();
  for (const [name, value] of inputs) data.append(name, value);
  return data;
}

const row = (was: string, label: string, start: string, end: string): [string, string][] => [
  ["was", was],
  ["label", label],
  ["start", start],
  ["end", end],
];

function shown(field: string, value: unknown): [string, string] {
  return ["shown", JSON.stringify({ field, value })];
}

test("a group's form asks for every place of it, cleared where it is left empty", () => {
  expect(
    editChanges("apply", form(["value:apply:start", ""], ["value:apply:end", "2026-06-30 前"])),
  ).toEqual([
    { field: "apply:start", value: null },
    { field: "apply:end", value: { date: "2026-06-30", mark: "before" } },
    { field: "apply:rolling", value: null },
  ]);
  expect(editChanges("majors", form(["value:majors", " 软件工程\n\n人工智能 "]))).toEqual([
    { field: "majors", value: ["软件工程", "人工智能"] },
  ]);
  expect(() => editChanges("apply", form(["value:apply:end", "6月30日"]))).toThrow(FormError);
});

test("a field's value isn't taken from an input of the form's own with its name", () => {
  const feedback = form(["kind", "edit"], ["value:kind", "pre_recommendation"]);
  expect(fieldValue("kind", feedback)).toBe("pre_recommendation");
});

test("a correction asks for the places its form names, and the other dates when they are there", () => {
  const end = { date: "2026-06-30" };
  const apply: [string, string][] = [
    ["place", "apply:start"],
    ["place", "apply:end"],
    ["value:apply:start", ""],
    ["value:apply:end", "2026-06-30"],
  ];
  const changes = [
    { field: "apply:start", value: null },
    { field: "apply:end", value: end },
  ];
  expect(correctionOf(form(...apply))).toEqual(changes);
  expect(correctionOf(form(...apply, ...row("", "初试", "", "2026-06-30")))).toEqual([
    ...changes,
    { field: "dates:初试", value: { end } },
  ]);
});

test("a place left as the form showed it isn't sent, whatever it is by then", () => {
  const apply = [
    shown("apply:start", { date: "2026-06-01" }),
    shown("apply:end", null),
    shown("apply:rolling", null),
  ];
  const start: [string, string] = ["value:apply:start", "2026-06-01"];
  const end = { field: "apply:end", value: { date: "2026-06-30" } };
  expect(editChanges("apply", form(...apply, start, ["value:apply:end", "2026-06-30"]))).toEqual([
    end,
  ]);
  expect(() => editChanges("apply", form(...apply, start))).toThrow(FormError);
  expect(
    editChanges(
      "dates",
      form(
        shown("dates:初试", { start: { date: "2026-07-01" } }),
        shown("dates:复试", { end: { date: "2026-07-05" } }),
        ...row("初试", "初试", "2026-07-01", ""),
        ...row("复试", "复试", "", "2026-07-06"),
      ),
    ),
  ).toEqual([{ field: "dates:复试", value: { end: { date: "2026-07-06" } } }]);
});

test("the other dates are renamed, cleared and added by their rows", () => {
  const start = { date: "2026-07-01" };
  expect(
    editChanges(
      "dates",
      form(
        ...row("初试", "笔试", "2026-07-01", ""),
        ...row("复试", "", "", ""),
        // Its name goes to another row's.
        ...row("公示", "名单公示", "", "2026-07-03"),
        ...row("", "公示", "2026-07-01", ""),
        ...row("", "", "", ""),
      ),
    ),
  ).toEqual([
    { field: "dates:笔试", value: { start } },
    { field: "dates:名单公示", value: { end: { date: "2026-07-03" } } },
    { field: "dates:公示", value: { start } },
    { field: "dates:初试", value: null },
    { field: "dates:复试", value: null },
  ]);
  for (const rows of [
    row("初试", "", "2026-07-01", ""),
    row("初试", "初试", "", ""),
    [...row("初试", "面试", "2026-07-01", ""), ...row("", "面试", "2026-07-02", "")],
  ]) {
    expect(() => editChanges("dates", form(...rows))).toThrow(FormError);
  }
});
