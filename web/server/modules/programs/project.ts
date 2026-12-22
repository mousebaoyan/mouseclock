import { isDeepStrictEqual } from "node:util";
import { inFieldOrder } from "./fields.ts";
import {
  ProgramColumns,
  type DateWindow,
  type Evidence,
  type Kind,
  type Role,
  type StoredValue,
  type TimeValue,
} from "./schemas.ts";
import { inOrder } from "./time.ts";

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

export type Reversed = { version_id: number | null; key: string };

export type State = ReturnType<typeof project>;

export function project({ versions, edits, decisions }: Facts) {
  const pins = pinsOf(edits, decisions);
  // The fields as the notices alone give them.
  const said = new Map<string, { value: StoredValue; version: Version }>();
  const doubted = new Map<string, Question & { key: string }>();
  const changes = new Map<number, string[]>();
  // What starts a window after it ends: a version's value, held back for it, or, with no version,
  // both ends as people set them.
  const reversed = reversedKeys(pins.keys(), (key) => pins.get(key)?.new_value ?? null).map(
    (key): Reversed => ({ version_id: null, key }),
  );

  const byDate = versions.toSorted(
    (a, b) => (a.published_on ?? "").localeCompare(b.published_on ?? "") || a.number - b.number,
  );
  for (const version of byDate) {
    const taken = new Map<string, StoredValue>();
    for (const key of inFieldOrder(Object.keys(version.fields))) {
      const { value } = version.fields[key];
      const now = said.get(key);
      if (version.role === "result" ? !listAdds(key, now ?? doubted.get(key)) : vaguer(value, now))
        continue;
      const decided = decisionOn(decisions, version, key);
      if (decided === "rejected") continue;
      if (decided === undefined && Object.hasOwn(version.doubts, key)) {
        if (!isDeepStrictEqual(value, now?.value)) {
          doubted.set(key, { reason: version.doubts[key], version, key });
        }
        continue;
      }
      taken.set(key, value);
    }
    // The windows as they would be, with what people set: an earlier yes is no yes to a window the
    // value reverses now.
    const shown = (key: string) => {
      const pin = pins.get(key);
      return pin ? pin.new_value : (taken.get(key) ?? said.get(key)?.value ?? null);
    };
    const backwards = reversedKeys(taken.keys(), shown);
    const changed = [];
    for (const [key, value] of taken) {
      const pin = pins.get(key);
      if (!pin && backwards.includes(key)) {
        doubted.set(key, { reason: "implausible", version, key });
        reversed.push({ version_id: version.id, key });
        continue;
      }
      if (version.role !== "result") doubted.delete(key);
      const before = said.get(key)?.value;
      if (!(pin && pin.at < version.at) && !isDeepStrictEqual(value, before)) changed.push(key);
      said.set(key, { value, version });
    }
    changes.set(version.id, changed);
  }

  const fields = new Map<string, Current>();
  for (const key of inFieldOrder(new Set([...said.keys(), ...pins.keys()]))) {
    const pin = pins.get(key);
    const from = said.get(key);
    if (pin && !isColumn(key) && pin.new_value !== null) {
      fields.set(key, { value: pin.new_value, edit_id: pin.id });
    } else if (!pin && from) {
      fields.set(key, { value: from.value, version_id: from.version.id });
    }
  }

  const questions: Question[] = [
    ...[...doubted.values()].filter(({ version, key }) =>
      isNews(version, version.fields[key].value, pins.get(key)),
    ),
    ...inFieldOrder(pins.keys()).flatMap((key) => {
      const from = said.get(key);
      return from && isNews(from.version, from.value, pins.get(key))
        ? [{ reason: "conflicts_edit" as const, version: from.version, key }]
        : [];
    }),
  ];
  const call = byDate.findLast((version) => version.role === "call");
  if (
    call?.doubts["apply:end"] === "no_deadline" &&
    decisionOn(decisions, call, null) === undefined &&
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
    questions,
    pins,
    reversed,
  };
}

const COLUMNS: string[] = ProgramColumns.keyof().options;

export function isColumn(field: string) {
  return COLUMNS.includes(field);
}

// Each field's latest edit, unless a person let a notice's value over it since.
function pinsOf(edits: Edit[], decisions: Decision[]) {
  const pins = new Map(edits.toSorted((a, b) => a.id - b.id).map((edit) => [edit.field, edit]));
  for (const { key, status, at } of decisions) {
    const pin = key === null ? undefined : pins.get(key);
    if (pin && status === "accepted" && at > pin.at) pins.delete(pin.field);
  }
  return pins;
}

// The last decision on a version's field, if it was about the value the version has now.
function decisionOn(decisions: Decision[], version: Version, key: string | null) {
  const value = key === null ? null : version.fields[key].value;
  return decisions
    .filter(
      (d) => d.version_id === version.id && d.key === key && isDeepStrictEqual(d.value, value),
    )
    .toSorted((a, b) => a.at - b.at)
    .at(-1)?.status;
}

// A list tells what follows the selection, such as the deadline to confirm a place: it only adds
// what other notices don't give, and never when or where to apply.
function listAdds(key: string, given: object | undefined) {
  return given === undefined && !key.startsWith("apply");
}

// A day without its time, where the field has a time of that day, says nothing new: taking it would
// move a 12:00 deadline to the end of the day.
function vaguer(value: StoredValue, now: { value: StoredValue | null } | undefined) {
  const day = timeOf(value);
  const time = timeOf(now?.value ?? null);
  return (
    day !== undefined &&
    time !== undefined &&
    "date" in day &&
    "time" in time &&
    !("time" in day) &&
    day.mark === undefined &&
    day.date === time.date
  );
}

// Whether a version's value is one the person who set the field hasn't seen. A list's isn't put to
// them, as it would add nothing.
function isNews(version: Version, value: StoredValue, pin: Edit | undefined) {
  return (
    !pin ||
    (version.at > pin.at &&
      version.role !== "result" &&
      !isDeepStrictEqual(value, pin.new_value) &&
      !vaguer(value, { value: pin.new_value }))
  );
}

// Of `keys`, those of windows that start after they end (design §8.3).
function reversedKeys(keys: Iterable<string>, valueOf: (key: string) => StoredValue | null) {
  return [...keys].filter((key) => {
    const window = windowOf(key, valueOf);
    return window !== undefined && !inOrder(window);
  });
}

const WINDOWS: Record<string, string> = { apply: "报名时间", event: "活动时间" };

// The window a key is an end of, or the other date it is.
function windowOf(key: string, valueOf: (key: string) => StoredValue | null) {
  if (key.startsWith("dates:")) return dateOf(valueOf(key));
  const [field, part] = key.split(":");
  if (!Object.hasOwn(WINDOWS, field) || (part !== "start" && part !== "end")) return undefined;
  return { start: timeOf(valueOf(`${field}:start`)), end: timeOf(valueOf(`${field}:end`)) };
}

export function windowName(key: string) {
  return key.startsWith("dates:") ? key.slice("dates:".length) : WINDOWS[key.split(":")[0]];
}

export function timeOf(value: StoredValue | null): TimeValue | undefined {
  return isObject(value) && ("date" in value || "month" in value) ? value : undefined;
}

function dateOf(value: StoredValue | null): { start?: TimeValue; end?: TimeValue } | undefined {
  return isObject(value) && !("date" in value || "month" in value) ? value : undefined;
}

function isObject(value: StoredValue | null): value is TimeValue | DateWindow {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
