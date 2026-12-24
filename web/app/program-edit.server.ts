import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { fieldLabel, fieldOf, placesOf } from "../server/modules/programs/fields.ts";
import { StoredValue, type TimeValue } from "../server/modules/programs/schemas.ts";
import { formText } from "./admin.server.ts";
import { parseTime, TIME_HINT } from "./time.ts";

type Change = { field: string; value: StoredValue | null };

// What people typed that can't be sent as it is, said so they can fix it.
export class FormError extends Error {}

// What an edit form asks of the places of its group.
export function editChanges(group: string, form: FormData): Change[] {
  return touched(
    group === "dates"
      ? dateChanges(form)
      : placesOf(group).map((field) => ({ field, value: fieldValue(field, form) })),
    form,
  );
}

const Shown = z.object({ field: z.string(), value: StoredValue.nullable() });

// Only the places changed from what the form showed: someone else may have changed the rest since.
function touched(changes: Change[], form: FormData) {
  const shown = form
    .getAll("shown")
    .flatMap((text) => (typeof text === "string" ? Shown.parse(JSON.parse(text)) : []));
  const left = changes.filter((change) => !shown.some((place) => isDeepStrictEqual(place, change)));
  if (left.length === 0) throw new FormError("内容未修改，请修改后再提交");
  return left;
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

// What a reviewer says an item should have been (components/extraction-review.tsx): the places its
// form asks about, and the other dates where it has their rows.
export function correctionOf(form: FormData): Change[] {
  const places = form.getAll("place").filter((field) => typeof field === "string");
  return touched(
    [
      ...places.map((field) => ({ field, value: fieldValue(field, form) })),
      ...(form.has("was") ? dateChanges(form) : []),
    ],
    form,
  );
}

// A date renamed is its old name cleared and its new one set.
function dateChanges(form: FormData): Change[] {
  const all = (name: string) =>
    form.getAll(name).map((value) => (typeof value === "string" ? value.trim() : ""));
  const [starts, ends] = [all("start"), all("end")];
  const set = all("label").flatMap((label, i) => {
    const value = windowIn(label, starts[i], ends[i]);
    if (!label && !value) return [];
    if (!label) throw new FormError("请为每个时间填写名称，例如「初试」");
    if (!value) throw new FormError(`「${label}」需要填写开始或结束时间`);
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
  if (!start) return end ? { end } : null;
  return end ? { start, end } : { start };
}

function timeIn(text: string, label: string): TimeValue | undefined {
  if (!text) return undefined;
  const value = parseTime(text);
  if (!value) throw new FormError(`${label}的格式有误，${TIME_HINT}`);
  return value;
}
