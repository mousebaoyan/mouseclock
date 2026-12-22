import { KIND_LABELS } from "./kinds.ts";
import type { Degree, Mode, StoredValue } from "./schemas.ts";
import { formatTime, formatWindow, timeOf, windowOf } from "./time.ts";

// Every place of a program people read, change and give feedback on: its name, cohort and kind,
// and the fields of design §8.2 as programs keep them, a part each for those made of parts. What
// it is called, what kind of value it has and where it stands in lists are all told here. Pages
// import this, so it stays free of Zod.

export type FieldType =
  | "name"
  | "cohort"
  | "kind"
  | "time"
  | "flag"
  | "url"
  | "mode"
  | "text"
  | "list"
  | "degrees"
  | "window";

type Field = {
  label: string;
  // As told next to the other parts of its field.
  part?: string;
  type: FieldType;
};

export const MODES: Record<Mode, string> = {
  online: "线上",
  offline: "线下",
  hybrid: "线上和线下",
};
export const DEGREES: Record<Degree, string> = { master: "硕士", direct_phd: "直博" };

const COLUMNS = {
  name: { label: "名称", type: "name" },
  cohort: { label: "届", type: "cohort" },
  kind: { label: "类型", type: "kind" },
} as const satisfies Record<string, Field>;

const FIELDS = {
  "apply:start": { label: "报名开始", part: "开始", type: "time" },
  "apply:end": { label: "报名截止", part: "截止", type: "time" },
  "apply:rolling": { label: "额满即止", type: "flag" },
  apply_url: { label: "报名入口", type: "url" },
  "event:start": { label: "活动开始", part: "开始", type: "time" },
  "event:end": { label: "活动结束", part: "结束", type: "time" },
  "event:mode": { label: "活动形式", part: "形式", type: "mode" },
  "event:place": { label: "活动地点", part: "地点", type: "text" },
  // Stands for the other dates, each `dates:` and its own name.
  dates: { label: "其他时间安排", type: "window" },
  degrees: { label: "招收类型", type: "degrees" },
  majors: { label: "招收专业", type: "list" },
  requirements: { label: "申请条件", type: "list" },
  materials: { label: "申请材料", type: "list" },
  assessment: { label: "考核方式", type: "list" },
  quota: { label: "招收名额", type: "text" },
  benefits: { label: "相关待遇", type: "list" },
  contacts: { label: "联系方式", type: "list" },
} as const satisfies Record<string, Field>;

const PLACES = new Map<string, Field>(Object.entries({ ...COLUMNS, ...FIELDS }));
const ORDER = Object.keys(FIELDS);

// What pages show and edit together: a field with all its parts, or, as "program", its name,
// cohort and kind.
export type FieldGroup = GroupOf<keyof typeof FIELDS>;
type GroupOf<Key> = Key extends `${infer Group}:${string}` ? Group : Key;

const GROUPS: Record<string, string> = { apply: "报名时间", event: "活动安排" };

export function groupOf(key: string) {
  return isColumn(key) ? "program" : key.split(":", 1)[0];
}

export function groupLabel(group: string) {
  return GROUPS[group] ?? fieldLabel(group);
}

// The groups of fields in order, without the program's name, cohort and kind.
export const FIELD_GROUPS = [...new Set(ORDER.map(groupOf))];

// The places of a group, but for the other dates, which only a program can tell.
export function placesOf(group: string) {
  return [...PLACES.keys()].filter((key) => key !== "dates" && groupOf(key) === group);
}

// What a program has besides its fields.
export function isColumn(key: string) {
  return Object.hasOwn(COLUMNS, key);
}

export function fieldOf(key: string): Field | undefined {
  return key.startsWith("dates:")
    ? { label: key.slice("dates:".length), type: "window" }
    : PLACES.get(key);
}

export function fieldLabel(key: string) {
  return fieldOf(key)?.label ?? key;
}

export function partLabel(key: string) {
  return fieldOf(key)?.part ?? fieldLabel(key);
}

function rank(key: string) {
  return ORDER.indexOf(key.startsWith("dates:") ? "dates" : key);
}

export function inFieldOrder<T>(items: Iterable<T>, keyOf: (item: T) => string) {
  return [...items].toSorted((a, b) => rank(keyOf(a)) - rank(keyOf(b)));
}

// A place's value as pages show it.
export function formatValue(key: string, value: StoredValue | null, thisYear: number) {
  if (value === null) return "（空）";
  if (typeof value === "boolean") return value ? "是" : "否";
  if (typeof value === "number") return `${value} 届`;
  const type = fieldOf(key)?.type;
  if (typeof value === "string") {
    return type === "kind"
      ? nameIn(KIND_LABELS, value)
      : type === "mode"
        ? nameIn(MODES, value)
        : value;
  }
  if (Array.isArray(value)) {
    return type === "degrees"
      ? value.map((item) => nameIn(DEGREES, item)).join("、")
      : value.join("；");
  }
  const time = timeOf(value);
  return time ? formatTime(time, thisYear) : formatWindow(windowOf(value) ?? {}, thisYear);
}

function nameIn(names: Record<string, string>, value: string) {
  return names[value] ?? value;
}
