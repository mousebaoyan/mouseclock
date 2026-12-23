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
    notice_id: id,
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
// Another reading of its notice.
const rereading = (of: Version) => ({ notice_id: of.notice_id });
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
    // Of its changes, only what an earlier notice said otherwise.
    expect(state.replaced.get(list.id)).toEqual([]);
    expect(state.replaced.get(late.id)).toEqual([{ field: "quota", before: "10", after: "20" }]);
  }
  // What another notice says stands before a list's, however late or doubtful.
  const doubted = version("2026-06-21", { quota: "50" }, DOUBTED);
  expect(outcome([list, doubted])).toMatchObject({
    values: { benefits: ["食宿"] },
    asked: [["low_confidence", "quota", 4]],
  });
});

test("a day without its time leaves a time of that day, but not one a person changed", () => {
  const noon = { date: "2026-06-30", time: "12:00" };
  const first = version("2026-05-01", { "apply:end": noon, "dates:确认参加": { end: noon } });
  const pins = [edit("apply:end", null), edit("dates:确认参加", { end: day("2026-07-01") })];
  const vague = version("2026-05-02", {
    "apply:end": day("2026-06-30"),
    "dates:确认参加": { end: day("2026-06-30") },
  });
  const { values, asked, state } = outcome([first, vague]);
  expect({ values, asked }).toEqual({
    values: { "apply:end": noon, "dates:确认参加": { end: noon } },
    asked: [],
  });
  expect(state.changes.get(vague.id)).toEqual([]);
  expect(outcome([first, vague], pins).asked).toEqual([
    ["conflicts_edit", "apply:end", 4],
    ["conflicts_edit", "dates:确认参加", 4],
  ]);
  const decided = [
    decide(vague, "apply:end", "accepted"),
    decide(vague, "dates:确认参加", "accepted"),
  ];
  expect(outcome([first, vague], pins, decided).values).toEqual(values);
  // It says again what stood, so an older notice's doubted value or another day is of no matter.
  const doubts = { "apply:end": "low_confidence" as const };
  const doubted = version("2026-05-01", { "apply:end": day("2026-07-01") }, { doubts });
  expect(outcome([first, doubted, vague]).asked).toEqual([]);
  const set = edit("apply:end", noon);
  const news = version("2026-05-02", { "apply:end": day("2026-07-01") });
  const back = version("2026-05-03", { "apply:end": day("2026-06-30") });
  expect(outcome([first, news, back], [set]).asked).toEqual([]);
  // What it says again asks, turned around.
  const start = edit("apply:start", day("2026-07-02"));
  expect(outcome([first, vague], [start]).asked).toEqual([["implausible", "apply:end", 1]]);
  // With its start told now, a window is another.
  const window = { start: day("2026-06-28"), end: day("2026-06-30") };
  const more = version("2026-05-03", { "dates:确认参加": window });
  expect(outcome([first, more]).values).toMatchObject({ "dates:确认参加": window });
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
  // Of two in doubt, the later one is asked about.
  const later = version("2026-05-03", { quota: "30" }, DOUBTED);
  expect(outcome([first, doubted, later]).asked).toEqual([["low_confidence", "quota", 5]]);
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
  // One saying again what they changed is, in doubt or not; and of two, the later one.
  const doubted = version("2026-05-03", { quota: "10" }, DOUBTED);
  expect(outcome([first, doubted], [pin]).asked).toEqual([["low_confidence", "quota", 8]]);
  expect(outcome([first, news, doubted], [pin]).asked).toEqual([["low_confidence", "quota", 8]]);
});

test("a value let through on a duplicate is asked about where a person set the one kept", () => {
  const first = version("2026-05-01", { quota: "10" });
  const merged = version("2026-05-02", { quota: "20" }, DOUBTED);
  const pin = edit("quota", "15");
  const accepted = decide(merged, "quota", "accepted");
  merged.at = ++ids;
  expect(outcome([first, merged], [pin], [accepted])).toMatchObject({
    values: { quota: "15" },
    asked: [["conflicts_edit", "quota", 2]],
  });
  expect(outcome([first, merged], [], [accepted]).values).toEqual({ quota: "20" });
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

test("a window's ends are checked as they are now, not as each notice came", () => {
  const ends = (start: string | null, end: string | null) => ({
    ...(start && { "apply:start": day(start) }),
    ...(end && { "apply:end": day(end) }),
  });
  const camp = version("2026-05-01", ends("2026-06-20", "2026-06-30"));
  const sooner = version("2026-05-02", ends(null, "2026-06-10"));
  expect(outcome([camp, sooner]).asked).toEqual([["implausible", "apply:end", 2]]);
  // The other end follows, and it stands after all.
  const start = version("2026-05-03", ends("2026-06-01", null));
  expect(outcome([camp, sooner, start])).toMatchObject({
    values: ends("2026-06-01", "2026-06-10"),
    asked: [],
  });
  // What a person sets is held against the window now, not one a notice has moved since.
  const moved = version("2026-05-04", ends("2026-07-10", "2026-07-30"));
  const { values, asked, state } = outcome([camp, moved], [edit("apply:start", day("2026-07-05"))]);
  expect({ values, asked }).toEqual({ values: ends("2026-07-05", "2026-07-30"), asked: [] });
  expect(state.reversed).toEqual([]);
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
  // Another notice is asked about, another reading of this one isn't.
  const next = version("2026-05-03", {}, { doubts });
  expect(outcome([call, next], [], [confirmed]).asked).toHaveLength(1);
  const reading = version("2026-05-01", {}, { doubts, ...rereading(call) });
  expect(outcome([call, reading], [], [confirmed]).asked).toEqual([]);
});

test("a notice read again is asked about only where it says something else", () => {
  const first = version("2026-05-01", { quota: "10" }, DOUBTED);
  const same = version("2026-05-01", { quota: "10" }, { ...DOUBTED, ...rereading(first) });
  const other = version("2026-05-01", { quota: "20" }, { ...DOUBTED, ...rereading(first) });
  const rejected = [decide(first, "quota", "rejected")];
  expect(outcome([first, same], [], rejected)).toMatchObject({ values: {}, asked: [] });
  expect(outcome([first, other], [], rejected).asked).toHaveLength(1);
  const accepted = [decide(first, "quota", "accepted")];
  expect(outcome([first, same], [], accepted)).toMatchObject({
    values: { quota: "10" },
    asked: [],
  });

  // Whoever set the field saw what the notice said then.
  const wrong = version("2026-05-01", { quota: "10" });
  const pin = edit("quota", "15");
  const repeated = version("2026-05-01", { quota: "10" }, rereading(wrong));
  const revised = version("2026-05-01", { quota: "20" }, rereading(wrong));
  expect(outcome([wrong, repeated], [pin]).asked).toEqual([]);
  expect(outcome([wrong, revised], [pin]).asked).toHaveLength(1);
});

test("a guess at the degrees, majors or address is left out unless a person let it through", () => {
  const doubts = { majors: "low_confidence", quota: "low_confidence" } as const;
  const guess = version("2026-05-01", { majors: ["软件工程"], quota: "10" }, { doubts });
  expect(outcome([guess])).toMatchObject({ values: {}, asked: [["low_confidence", "quota", 1]] });
  const accepted = [decide(guess, "majors", "accepted")];
  expect(outcome([guess], [], accepted).values).toEqual({ majors: ["软件工程"] });
});
