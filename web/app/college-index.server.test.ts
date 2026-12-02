import { expect, test } from "vitest";
import { schoolInitial } from "./college-index.server.ts";

test("school initials use the pronunciation of the name, including polyphonic words", () => {
  expect(
    ["安徽大学", "北京大学", "重庆大学", "长安大学", "中国科学院大学"].map(schoolInitial),
  ).toEqual(["A", "B", "C", "C", "Z"]);
  expect(["HKUST", "123 学院"].map(schoolInitial)).toEqual(["H", "#"]);
});
