import { isDeepStrictEqual } from "node:util";
import { fieldLabel, groupLabel, groupOf, inFieldOrder, isColumn } from "./fields.ts";
import {
  ProgramColumns,
  type Evidence,
  type Kind,
  type Role,
  type StoredValue,
  type TimeValue,
} from "./schemas.ts";
import { inOrder, timeOf, windowOf } from "./time.ts";

// What a program is, worked out from what is known of it (design §8.4): what each notice said, what
// people changed and what they decided on the review page. Nothing here is kept but as a copy of
// what this gives, so the order things came in doesn't matter, and any of them can be taken back.

// What a notice made extraction doubt, found when its version is added (design §8.3).
export type Doubt =
  | "evidence_not_found"
  | "evidence_in_picture"
  | "low_confidence"
  | "implausible"
  // On "apply:end", which the notice doesn't give.
  | "no_deadline";

export type Part = { value: StoredValue; evidence: Evidence[]; confidence: number };

// Facts are put in order by `at`, when each was written, in seconds by the database's clock.
export type Version = {
  id: number;
  number: number;
  notice_id: number;
  snapshot_id: number;
  role: Role;
  name: string;
  cohort: number;
  kind: Kind;
  published_on: string | null;
  fields: Record<string, Part>;
  doubts: Record<string, Doubt>;
  at: number;
};
// One not reverted; null cleared the field.
export type Edit = { id: number; field: string; new_value: StoredValue | null; at: number };
// What people decided about a version's field, or, with no key, about its having no deadline.
export type Decision = {
  version_id: number;
  key: string | null;
  value: StoredValue | null;
  status: "accepted" | "rejected";
  at: number;
};
export type Facts = { versions: Version[]; edits: Edit[]; decisions: Decision[] };

// A field's value and where it is from.
export type Current = { value: StoredValue } & ({ version_id: number } | { edit_id: number });

// What waits on the review page, for a person's yes to change what the program is.
export type Question = {
  reason: Doubt | "conflicts_edit";
  version: Version;
  key: string | null;
};

// A version's value for a field where an earlier notice said another.
export type Replaced = { field: string; before: StoredValue; after: StoredValue };

// What starts a window after it ends: a version's value, held back for it, or, with no version,
// both ends as people set them.
export type Reversed = { version_id: number | null; key: string };

export type State = ReturnType<typeof project>;

// What a model not sure of it mostly made up, going by what reviewers turned down (design §8.3).
export const GUESSED = ["degrees", "majors", "apply_url"];

// What a version says of a field.
type Claim = {
  version: Version;
  // Its version's place among them by date.
  place: number;
  value: StoredValue;
  // Waits for a person's yes.
  doubt: Doubt | null;
  // What stood when it came, if it only says the same less exactly.
  repeats: Claim | undefined;
};

export function project(facts: Facts) {
  const { versions } = facts;
  const edits = lastingEdits(facts);
  const pins = new Map(edits.map((edit) => [edit.field, edit]));
  const byDate = versions.toSorted(
    (a, b) => (a.published_on ?? "").localeCompare(b.published_on ?? "") || a.number - b.number,
  );
  const claims = new Map<string, Claim[]>();
  // What the notices alone give the field.
  const standing = (key: string) =>
    claims.get(key)?.findLast(({ doubt, repeats }) => doubt === null && !repeats);
  // The lists come last: they only add what the other notices don't give, and never when or where
  // to apply, as they tell what follows the selection, such as the deadline to confirm a place.
  const listsLast = [...byDate.entries()].toSorted(
    ([, a], [, b]) => Number(a.role === "result") - Number(b.role === "result"),
  );
  for (const [place, version] of listsLast) {
    for (const [key, { value }] of Object.entries(version.fields)) {
      const given = claims.get(key) ?? [];
      if (version.role === "result" && (given.length > 0 || key.startsWith("apply"))) continue;
      const decided = decisionOn(facts, version, key);
      if (decided === "rejected") continue;
      const guess = GUESSED.includes(key) && version.doubts[key] === "low_confidence";
      if (guess && decided === undefined) continue;
      const doubt = decided === undefined ? (version.doubts[key] ?? null) : null;
      const stood = standing(key);
      const repeats = stood && vaguer(value, stood.value) ? stood : undefined;
      claims.set(key, [...given, { version, place, value, doubt, repeats }]);
    }
  }

  // Of a window that would start after it ends, with what people set, the end said last waits: a
  // yes to it is none while the other end is as it is. Once that moves, it stands by itself.
  const reversed: Reversed[] = [];
  const shown = (key: string) => {
    const pin = pins.get(key);
    return pin ? pin.new_value : (standing(key)?.value ?? null);
  };
  for (const keys of windowsOf(claims.keys(), pins.keys())) {
    while (startsAfterEnd(keys, shown)) {
      const said = keys.flatMap((key) => {
        const claim = pins.has(key) ? undefined : standing(key);
        return claim ? [{ key, claim }] : [];
      });
      if (said.length === 0) {
        reversed.push(...keys.map((key) => ({ version_id: null, key })));
        break;
      }
      const last = Math.max(...said.map(({ claim }) => claim.place));
      for (const { key, claim } of said) {
        if (claim.place < last) continue;
        claim.doubt = "implausible";
        reversed.push({ version_id: claim.version.id, key });
      }
    }
  }

  const fields = new Map<string, Current>();
  const changes = new Map(versions.map((version): [number, string[]] => [version.id, []]));
  const replaced = new Map(versions.map((version): [number, Replaced[]] => [version.id, []]));
  const questions: Question[] = [];
  for (const key of inFieldOrder(new Set([...claims.keys(), ...pins.keys()]), (field) => field)) {
    const pin = pins.get(key);
    const now = standing(key);
    if (pin && !isColumn(key) && pin.new_value !== null) {
      fields.set(key, { value: pin.new_value, edit_id: pin.id });
    } else if (!pin && now) {
      fields.set(key, { value: now.value, version_id: now.version.id });
    }

    let before: StoredValue | undefined;
    for (const { version, value, doubt, repeats } of claims.get(key) ?? []) {
      if (doubt !== null || repeats) continue;
      if (!(pin && pin.at < version.at) && !isDeepStrictEqual(value, before)) {
        changes.get(version.id)?.push(key);
        if (before !== undefined) {
          replaced.get(version.id)?.push({ field: key, before, after: value });
        }
      }
      before = value;
    }

    // Only what the notices said last, when a yes to it would change the field.
    const last = claims.get(key)?.at(-1);
    const said = pin ? last : (last?.repeats ?? last);
    if (
      said &&
      (pin
        ? isNews(versions, said, key, pin)
        : said.doubt !== null && !isDeepStrictEqual(said.value, now?.value))
    ) {
      questions.push({ reason: said.doubt ?? "conflicts_edit", version: said.version, key });
    }
  }
  const call = byDate.findLast((version) => version.role === "call");
  if (
    call?.doubts["apply:end"] === "no_deadline" &&
    decisionOn(facts, call, null) === undefined &&
    !fields.has("apply:end") &&
    !fields.has("apply:rolling") &&
    !pins.has("apply:end") &&
    !questions.some((question) => question.key === "apply:end")
  ) {
    questions.push({ reason: "no_deadline", version: call, key: null });
  }

  // Named after its first call, or the notice it was made from until it has one.
  const byNumber = versions.toSorted((a, b) => a.number - b.number);
  const [first] = byNumber;
  return {
    name: (byNumber.find((version) => version.role === "call") ?? first).name,
    cohort: first.cohort,
    kind: first.kind,
    ...ProgramColumns.parse(
      Object.fromEntries([...pins].map(([key, pin]) => [key, pin.new_value])),
    ),
    fields,
    changes,
    replaced,
    questions,
    pins,
    edits,
    reversed,
  };
}

// The edits, but for those a person let a notice's value over since: on this program, not on the
// duplicate its version came from (review's mergeInto).
function lastingEdits({ versions, edits, decisions }: Facts) {
  const cameAt = new Map(versions.map((version) => [version.id, version.at]));
  return edits
    .filter(
      (edit) =>
        !decisions.some(
          ({ version_id, key, status, at }) =>
            key === edit.field &&
            status === "accepted" &&
            at > Math.max(edit.at, cameAt.get(version_id) ?? 0),
        ),
    )
    .toSorted((a, b) => a.id - b.id);
}

// The last decision on what a version says of a field, made on it or on another reading of its
// notice that says the same: a notice read again isn't asked about again.
function decisionOn({ versions, decisions }: Facts, version: Version, key: string | null) {
  const value = key === null ? null : version.fields[key].value;
  const readings = versions.filter((v) => v.notice_id === version.notice_id).map((v) => v.id);
  return decisions
    .filter(
      (d) => readings.includes(d.version_id) && d.key === key && isDeepStrictEqual(d.value, value),
    )
    .toSorted((a, b) => a.at - b.at)
    .at(-1)?.status;
}

// A day without its time, where the field has a time of that day, says nothing new: taking it would
// move a 12:00 deadline to the end of the day.
function vaguer(value: StoredValue, now: StoredValue | null | undefined): boolean {
  const [day, time] = [timeOf(value), timeOf(now)];
  if (day && time) return dayOf(day, time);
  // A window with an end like that and the rest the same.
  const [window, was] = [windowOf(value), windowOf(now)];
  if (!window || !was) return false;
  const ends = (["start", "end"] as const).filter(
    (end) => !isDeepStrictEqual(window[end], was[end]),
  );
  return (
    ends.length > 0 &&
    ends.every((end) => {
      const [to, from] = [window[end], was[end]];
      return to !== undefined && from !== undefined && dayOf(to, from);
    })
  );
}

function dayOf(day: TimeValue, time: TimeValue) {
  return (
    "date" in day &&
    "time" in time &&
    !("time" in day) &&
    day.mark === undefined &&
    day.date === time.date
  );
}

// Whether a notice's value is one the person who set the field hasn't seen, not even in an earlier
// reading of the notice, and not theirs less exactly. A list's isn't put to them, as it would add
// nothing.
function isNews(versions: Version[], { version, value }: Claim, key: string, pin: Edit) {
  const seen = versions.some(
    (v) =>
      v.notice_id === version.notice_id &&
      v.at <= pin.at &&
      isDeepStrictEqual(v.fields[key]?.value, value),
  );
  return (
    !seen &&
    version.at > pin.at &&
    version.role !== "result" &&
    !isDeepStrictEqual(value, pin.new_value) &&
    !vaguer(value, pin.new_value)
  );
}

// The windows by their keys: both ends of the application and the event, or the other date.
function windowsOf(...keys: Iterable<string>[]) {
  const dates = new Set(keys.flatMap((some) => [...some]).filter((k) => k.startsWith("dates:")));
  return [
    ["apply:start", "apply:end"],
    ["event:start", "event:end"],
    ...[...dates].map((key) => [key]),
  ];
}

function startsAfterEnd(keys: string[], valueOf: (key: string) => StoredValue | null) {
  const [start, end] = keys.map(valueOf);
  const window = keys.length === 1 ? windowOf(start) : { start: timeOf(start), end: timeOf(end) };
  return window !== undefined && !inOrder(window);
}

export function windowName(key: string) {
  return key.startsWith("dates:") ? fieldLabel(key) : groupLabel(groupOf(key));
}
