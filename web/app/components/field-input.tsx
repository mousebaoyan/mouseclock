import type { InferResponseType } from "hono/client";
import type { ComponentProps } from "react";
import {
  DEGREES,
  fieldLabel,
  fieldOf,
  isColumn,
  MODES,
  type FieldType,
} from "../../server/modules/programs/fields.ts";
import { KIND_LABELS } from "../../server/modules/programs/kinds.ts";
import type { StoredValue, TimeValue } from "../../server/modules/programs/schemas.ts";
import { timeOf, windowOf } from "../../server/modules/programs/time.ts";
import type { createApi } from "../api.server.ts";
import { TIME_HINT, timeText } from "../time.ts";
import { Field } from "./form.tsx";
import { Checkbox } from "./ui/checkbox.tsx";
import { Select } from "./ui/select.tsx";

export type Program = InferResponseType<
  ReturnType<typeof createApi>["programs"][":id"]["$get"],
  200
>;

// What a place of a program is now: one of its fields, or its name, cohort or kind.
export function currentOf(program: Program, field: string): StoredValue | undefined {
  if (field === "name" || field === "cohort" || field === "kind") return program[field];
  return program.fields.find((item) => item.field === field)?.value;
}

// The inputs for places of a program, by editors and in feedback alike, with what each is now.
// Their names are what program-edit.server.ts reads.
export function FieldInputs({ fields, program }: { fields: string[]; program: Program }) {
  const types = new Set(fields.map((field) => fieldOf(field)?.type));
  const hints = [
    (types.has("time") || types.has("window")) && TIME_HINT,
    types.has("list") && "每行填写一项",
    !fields.every(isColumn) && "留空即清除",
  ];
  return (
    <div>
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map((field) => (
          <FieldInput key={field} field={field} current={currentOf(program, field)} />
        ))}
      </div>
      <Hint text={hints.filter(Boolean).join("；")} />
    </div>
  );
}

function Hint({ text }: { text: string }) {
  return text && <p className="mt-1.5 text-xs text-muted-foreground">{text}</p>;
}

function FieldInput({ field, current }: { field: string; current: StoredValue | undefined }) {
  const type = fieldOf(field)?.type;
  const label = fieldLabel(field);
  // Apart from the form's own inputs, whose names a field may have too: feedback has a kind.
  const name = `value:${field}`;
  if (type === "time") {
    return (
      <Field label={label}>
        <TimeInput name={name} time={timeOf(current)} />
      </Field>
    );
  }
  if (type === "window") {
    const { start, end } = windowOf(current) ?? {};
    return (
      <>
        <Field label="开始">
          <TimeInput name={`${name}.start`} time={start} />
        </Field>
        <Field label="结束">
          <TimeInput name={`${name}.end`} time={end} />
        </Field>
      </>
    );
  }
  if (type === "flag") {
    return (
      <div className="flex items-end pb-2">
        <Checkbox name={name} defaultChecked={current === true}>
          {label}
        </Checkbox>
      </div>
    );
  }
  if (type === "degrees") {
    return (
      <fieldset>
        <legend className="mb-2 text-[13px] font-medium">{label}</legend>
        <div className="flex gap-5">
          {Object.entries(DEGREES).map(([value, shown]) => (
            <Checkbox
              key={value}
              name={name}
              value={value}
              defaultChecked={Array.isArray(current) && current.includes(value)}
            >
              {shown}
            </Checkbox>
          ))}
        </div>
      </fieldset>
    );
  }
  if (type === "list") {
    return (
      <Field label={label} className="sm:col-span-2">
        <textarea
          name={name}
          rows={4}
          defaultValue={Array.isArray(current) ? current.join("\n") : undefined}
          className="field"
        />
      </Field>
    );
  }
  const text =
    typeof current === "string" || typeof current === "number" ? String(current) : undefined;
  if (type === "mode" || type === "kind") {
    const options = Object.entries(type === "mode" ? MODES : KIND_LABELS);
    return (
      <div className="space-y-1.5">
        <span className="block text-[13px] font-medium">{label}</span>
        <Select
          name={name}
          aria-label={label}
          defaultValue={text ?? ""}
          options={[
            ...(type === "mode" ? [{ value: "", label: "未注明" }] : []),
            ...options.map(([value, shown]) => ({ value, label: shown })),
          ]}
        />
      </div>
    );
  }
  return (
    <Field label={label} className={type === "url" ? "sm:col-span-2" : undefined}>
      <input
        name={name}
        required={isColumn(field)}
        inputMode={type === "cohort" ? "numeric" : undefined}
        pattern={type === "cohort" ? String.raw`\d{4}` : undefined}
        maxLength={type && MAX_LENGTHS[type]}
        defaultValue={text}
        className="field"
      />
    </Field>
  );
}

// Takes what Field ties it to its label by.
function TimeInput({ time, ...rest }: { time: TimeValue | undefined } & ComponentProps<"input">) {
  return <input defaultValue={time && timeText(time)} className="field" {...rest} />;
}

const MAX_LENGTHS: Partial<Record<FieldType, number>> = { name: 200, text: 500, url: 2000 };

// The other dates, a row each with its name, which editors can change too, and two empty rows for
// ones the notice gave that aren't here yet.
export function DatesInputs({ program }: { program: Program }) {
  const rows: { label: string; start?: TimeValue; end?: TimeValue }[] = [
    ...program.fields.flatMap(({ field, label, value }) =>
      field.startsWith("dates:") ? [{ label, ...windowOf(value) }] : [],
    ),
    { label: "" },
    { label: "" },
  ];
  return (
    <fieldset className="space-y-2">
      <legend className="mb-1.5 text-[13px] font-medium">{fieldLabel("dates")}</legend>
      {rows.map((row, i) => (
        <div key={i} className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          <input type="hidden" name="was" value={row.label} />
          <input
            name="label"
            aria-label="名称"
            placeholder="名称，例如初试"
            maxLength={50}
            defaultValue={row.label}
            className="field col-span-2 sm:col-span-1"
          />
          <TimeInput name="start" time={row.start} aria-label="开始" placeholder="开始" />
          <TimeInput name="end" time={row.end} aria-label="结束" placeholder="结束" />
        </div>
      ))}
      <Hint text={`${TIME_HINT}；清空一行即删除该时间`} />
    </fieldset>
  );
}
