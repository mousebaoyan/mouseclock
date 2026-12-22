import { expect, test } from "vitest";
import { project, type Decision, type Edit, type Version } from "./project.ts";
import type { StoredValue } from "./schemas.ts";

let ids = 0;

// A notice's version, number and time following the order they are made in unless said otherwise.
function version(
  published_on: string | null,
  values: Record<string, StoredValue>,
  given: Partial<Version> = {},
): Version {
  const id = ++ids;
  return {
    id,
    number: id,
    snapshot_id: id,
    role: "call",
    name: `通知 ${id}`,
    cohort: 2027,
    kind: "summer_camp",
    published_on,
    fields: Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, { value, evidence: [], confidence: 1 }]),
    ),
    doubts: {},
    at: id,
    ...given,
  };
}

function edit(field: string, new_value: StoredValue | null): Edit {
  const id = ++ids;
  return { id, field, new_value, at: id };
}

function decide(of: Version, key: string, status: Decision["status"]): Decision {
  return { version_id: of.id, key, value: of.fields[key].value, status, at: ++ids };
}

function outcome(...args: [Version[], Edit[]?, Decision[]?]) {
  const [versions, edits = [], decisions = []] = args;
  const state = project({ versions, edits, decisions });
  return {
    values: Object.fromEntries([...state.fields].map(([key, { value }]) => [key, value])),
    asked: state.questions.map((q) => [q.reason, q.key, q.version.number - versions[0].number + 1]),
    state,
  };
}

const day = (date: string) => ({ date });
const DOUBTED = { doubts: { quota: "low_confidence" as const } };

test("the order notices are read in doesn't matter, the day they came out does", () => {
  const early = version("2026-05-01", { quota: "10", majors: ["软件工程"] });
  const list = version("2026-06-20", { quota: "30", benefits: ["食宿"] }, { role: "result" });
  const late = version("2026-06-01", { quota: "20" }, { role: "update" });
  const undated = version(null, { quota: "0", contacts: ["甲"] });
  for (const versions of [
    [early, list, late, undated],
    [list, undated, late, early],
    [late, early, undated, list],
  ]) {
    const { values, state } = outcome(versions);
    expect(values).toEqual({
      majors: ["软件工程"],
      quota: "20",
      benefits: ["食宿"],
      contacts: ["甲"],
    });
    expect(state.changes.get(list.id)).toEqual(["benefits"]);
    expect(state.changes.get(late.id)).toEqual(["quota"]);
  }
});

test("a doubted value is asked about until a later notice gives the field or it says nothing new", () => {
  const first = version("2026-05-01", { quota: "10" });
  const doubted = version("2026-05-02", { quota: "20" }, DOUBTED);
  expect(outcome([first, doubted])).toMatchObject({
    values: { quota: "10" },
    asked: [["low_confidence", "quota", 2]],
  });
  const settled = version("2026-05-03", { quota: "30" });
  expect(outcome([first, doubted, settled])).toMatchObject({ values: { quota: "30" }, asked: [] });
  const same = version("2026-05-02", { quota: "10" }, DOUBTED);
  expect(outcome([first, same]).asked).toEqual([]);
  // A list doesn't settle it: let through, the notice's stands and the list adds nothing.
  const list = version("2026-05-04", { quota: "40" }, { role: "result" });
  expect(outcome([doubted, list]).asked).toEqual([["low_confidence", "quota", 1]]);
  expect(outcome([doubted, list], [], [decide(doubted, "quota", "accepted")])).toMatchObject({
    values: { quota: "20" },
    asked: [],
  });
});

test("a decision holds while the version still says what it was about, the last one first", () => {
  const doubted = version("2026-05-01", { quota: "20" }, DOUBTED);
  const accepted = decide(doubted, "quota", "accepted");
  expect(outcome([doubted], [], [accepted, decide(doubted, "quota", "rejected")])).toMatchObject({
    values: {},
    asked: [],
  });
  // Extracted again, it says otherwise.
  const again = { ...doubted, fields: { quota: { ...doubted.fields.quota, value: "25" } } };
  expect(outcome([again], [], [accepted])).toMatchObject({
    values: {},
    asked: [["low_confidence", "quota", 1]],
  });
});

test("what a person set stands until they let a later notice's value over it", () => {
  const first = version("2026-05-01", { quota: "10" });
  const pin = edit("quota", "15");
  const news = version("2026-05-02", { quota: "20" });
  expect(outcome([first], [pin])).toMatchObject({ values: { quota: "15" }, asked: [] });
  const { values, asked, state } = outcome([first, news], [pin]);
  expect({ values, asked }).toEqual({
    values: { quota: "15" },
    asked: [["conflicts_edit", "quota", 3]],
  });
  expect(state.changes.get(news.id)).toEqual([]);
  expect(outcome([first, news], [pin], [decide(news, "quota", "rejected")])).toMatchObject({
    values: { quota: "15" },
    asked: [],
  });
  const accepted = decide(news, "quota", "accepted");
  expect(outcome([first, news], [pin], [accepted])).toMatchObject({
    values: { quota: "20" },
    asked: [],
  });
  // Set again since, or taken back.
  expect(outcome([first, news], [pin, edit("quota", null)], [accepted]).values).toEqual({});
  expect(outcome([first, news], []).values).toEqual({ quota: "20" });
  // One older than what they saw, read after it, is no news.
  const older = version("2026-04-30", { quota: "5" });
  expect(outcome([first, older], [pin]).asked).toEqual([]);
});

test("a window is checked as it would stand, and what turns it around waits, let through or not", () => {
  const camp = version("2026-05-01", {
    "event:start": day("2026-07-06"),
    "event:end": day("2026-07-09"),
  });
  const moved = version("2026-05-02", { "event:end": day("2026-07-03") });
  const accepted = decide(moved, "event:end", "accepted");
  for (const decisions of [[], [accepted]]) {
    const { values, asked, state } = outcome([camp, moved], [], decisions);
    expect(values).toMatchObject({ "event:end": day("2026-07-09") });
    expect(asked).toEqual([["implausible", "event:end", 2]]);
    expect(state.reversed).toEqual([{ version_id: moved.id, key: "event:end" }]);
  }
  // Someone moves the start too, and it fits.
  expect(outcome([camp, moved], [edit("event:start", day("2026-07-01"))])).toMatchObject({
    values: { "event:start": day("2026-07-01"), "event:end": day("2026-07-03") },
    asked: [],
  });
});

test("a call without a deadline is asked about while the program has none", () => {
  const doubts = { "apply:end": "no_deadline" as const };
  const call = version("2026-05-01", {}, { doubts });
  expect(outcome([call]).asked).toEqual([["no_deadline", null, 1]]);
  const confirmed = {
    version_id: call.id,
    key: null,
    value: null,
    status: "accepted" as const,
    at: ++ids,
  };
  expect(outcome([call], [], [confirmed]).asked).toEqual([]);
  expect(outcome([call], [edit("apply:end", day("2026-06-01"))]).asked).toEqual([]);
  expect(outcome([call], [edit("apply:end", null)]).asked).toEqual([]);
  const put = version("2026-05-02", { "apply:end": day("2026-06-01") }, { role: "update" });
  expect(outcome([call, put]).asked).toEqual([]);
  const sure = version("2026-05-03", {});
  expect(outcome([call, sure]).asked).toEqual([]);
});
