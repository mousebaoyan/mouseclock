import { fieldLabel, fieldOf, placesOf } from "../server/modules/programs/fields.ts";
import type { StoredValue, TimeValue } from "../server/modules/programs/schemas.ts";
import { formText } from "./admin.server.ts";
import { parseTime, TIME_HINT } from "./time.ts";

type Change = { field: string; value: StoredValue | null };

// What people typed that can't be sent as it is, said so they can fix it.
export class FormError extends Error {}

// What an edit form asks of each place of its group; the API leaves out those that stay the same.
export function editChanges(group: string, form: FormData): Change[] {
  return group === "dates"
    ? dateChanges(form)
    : placesOf(group).map((field) => ({ field, value: fieldValue(field, form) }));
}

// What a place's inputs (components/field-input.tsx) say it should be; left empty, cleared.
export function fieldValue(field: string, form: FormData): StoredValue | null {
  const type = fieldOf(field)?.type;
  const name = `value:${field}`;
  const text = formText(form, name).trim();
  if (type === "time") return timeIn(text, fieldLabel(field)) ?? null;
  if (type === "window") {
    const [start, end] = ["start", "end"].map((edge) => formText(form, `${name}.${edge}`));
    return windowIn(fieldLabel(field), start, end);
  }
  if (type === "flag") return form.has(name) ? true : null;
  if (type === "cohort") return text ? Number(text) : null;
  if (type === "degrees") {
    const chosen = form.getAll(name).filter((value) => typeof value === "string");
    return chosen.length > 0 ? chosen : null;
  }
  if (type === "list") {
    const items = text
      .split("\n")
      .map((item) => item.trim())
      .filter(Boolean);
    return items.length > 0 ? items : null;
  }
  return text || null;
}

// A date renamed is its old name cleared and its new one set.
function dateChanges(form: FormData): Change[] {
  const all = (name: string) =>
    form.getAll(name).map((value) => (typeof value === "string" ? value.trim() : ""));
  const [starts, ends] = [all("start"), all("end")];
  const set = all("label").flatMap((label, i) => {
    const value = windowIn(label, starts[i], ends[i]);
    if (!label && !value) return [];
    if (!label) throw new FormError("每个时间都要写上名称，比如「初试」");
    if (!value) throw new FormError(`「${label}」要写开始或结束的时间`);
    return [{ field: `dates:${label}`, value }];
  });
  if (new Set(set.map(({ field }) => field)).size < set.length) {
    throw new FormError("其他时间的名称有重复");
  }
  const cleared = all("was")
    .map((label) => `dates:${label}`)
    .filter((field) => field !== "dates:" && !set.some((change) => change.field === field));
  return [...set, ...cleared.map((field) => ({ field, value: null }))];
}

function windowIn(label: string, startText: string, endText: string) {
  const start = timeIn(startText.trim(), `「${label}」的开始`);
  const end = timeIn(endText.trim(), `「${label}」的结束`);
  return start ? { start, end } : end ? { end } : null;
}

function timeIn(text: string, label: string): TimeValue | undefined {
  if (!text) return undefined;
  const value = parseTime(text);
  if (!value) throw new FormError(`${label}的写法不对，${TIME_HINT}`);
  return value;
}
