import type { InferResponseType } from "hono/client";
import type { ReactNode } from "react";
import { Form, Link, useNavigation } from "react-router";
import type { FieldKey, TimeValue } from "../../server/modules/programs/schemas.ts";
import type { createApi } from "../api.server.ts";
import { DEGREES, fieldLabel, MODES } from "../fields.ts";
import { TIME_HINT, timeText } from "../time.ts";
import { Field, FormMessage } from "./form.tsx";
import { PROGRAM_KINDS } from "./tags.tsx";
import { Button, buttonVariants } from "./ui/button.tsx";
import { Checkbox } from "./ui/checkbox.tsx";
import { Select } from "./ui/select.tsx";

type ProgramApi = ReturnType<typeof createApi>["programs"][":id"];
type Program = InferResponseType<ProgramApi["$get"], 200>;

// What a form edits: the program's name, cohort and kind, or one of its fields.
export type EditField = "program" | FieldKey;

// Opens a field's form in place: the address says which, so a reload keeps it open.
export function EditLink({ field, label = "修改" }: { field: EditField; label?: string }) {
  return (
    <Link
      to={`?edit=${field}`}
      replace
      preventScrollReset
      className={buttonVariants({ variant: "ghost", size: "xs", className: "-my-1" })}
    >
      {label}
    </Link>
  );
}

// A field's form. Its inputs' names are what program-edit.server.ts reads.
export function EditForm({
  field,
  program,
  error,
}: {
  field: EditField;
  program: Program;
  error?: string;
}) {
  const busy = useNavigation().state !== "idle";
  return (
    <Form method="post" preventScrollReset className="card space-y-4 p-4 sm:p-5">
      <input type="hidden" name="intent" value="edit" />
      <input type="hidden" name="field" value={field} />
      <Inputs field={field} program={program} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="修改理由">
          <input
            name="reason"
            required
            maxLength={500}
            placeholder="例如：补充通知调整了截止时间"
            className="field"
          />
        </Field>
        <Field label="修改依据" hint="原文或截图的链接，或者写明在哪看到的">
          <input name="basis" required maxLength={2000} className="field" />
        </Field>
      </div>
      <FormMessage error={error} />
      <div className="flex gap-2">
        <Button size="sm" disabled={busy}>
          {busy ? "正在保存…" : "保存"}
        </Button>
        <Link
          to="."
          replace
          preventScrollReset
          className={buttonVariants({ variant: "outline", size: "sm" })}
        >
          取消
        </Link>
      </div>
    </Form>
  );
}

const CLEAR_HINT = "全部留空即清除该项";

function Inputs({ field, program }: { field: EditField; program: Program }) {
  const { fields } = program;
  if (field === "program") {
    return (
      <div className="grid gap-3 sm:grid-cols-[1fr_7rem_8rem]">
        <Field label="项目名称">
          <input
            name="name"
            required
            maxLength={200}
            defaultValue={program.name}
            className="field"
          />
        </Field>
        <Field label="届">
          <input
            name="cohort"
            inputMode="numeric"
            pattern="\d{4}"
            required
            defaultValue={program.cohort}
            className="field"
          />
        </Field>
        <div className="space-y-1.5">
          <span className="block text-[13px] font-medium">类型</span>
          <Select
            name="kind"
            aria-label="类型"
            defaultValue={program.kind}
            options={Object.entries(PROGRAM_KINDS).map(([value, { label }]) => ({
              value,
              label,
            }))}
          />
        </div>
      </div>
    );
  }
  if (field === "apply") {
    const { start, end, rolling } = fields.apply ?? {};
    return (
      <Times hint={`${TIME_HINT}；${CLEAR_HINT}`}>
        <TimeInput name="start" label="报名开始" value={start?.value} />
        <TimeInput name="end" label="报名截止" value={end?.value} />
        <div className="flex items-end pb-2">
          <Checkbox name="rolling" defaultChecked={rolling !== undefined}>
            额满即止
          </Checkbox>
        </div>
      </Times>
    );
  }
  if (field === "event") {
    const { start, end, mode, place } = fields.event ?? {};
    return (
      <Times hint={`${TIME_HINT}；${CLEAR_HINT}`}>
        <TimeInput name="start" label="活动开始" value={start?.value} />
        <TimeInput name="end" label="活动结束" value={end?.value} />
        <div className="space-y-1.5">
          <span className="block text-[13px] font-medium">活动形式</span>
          <Select
            name="mode"
            aria-label="活动形式"
            defaultValue={mode?.value ?? ""}
            options={[
              { value: "", label: "未注明" },
              ...Object.entries(MODES).map(([value, label = value]) => ({ value, label })),
            ]}
          />
        </div>
        <Field label="活动地点">
          <input name="place" maxLength={500} defaultValue={place?.value} className="field" />
        </Field>
      </Times>
    );
  }
  if (field === "dates") {
    // Two empty rows for dates the notice gave that aren't here yet.
    const rows: { label: string; start?: TimeValue; end?: TimeValue }[] = [
      ...(fields.dates ?? []).map((date) => ({ label: date.label, ...date.value })),
      { label: "" },
      { label: "" },
    ];
    return (
      <fieldset className="space-y-2">
        <legend className="mb-1.5 text-[13px] font-medium">其他时间安排</legend>
        {rows.map((row, i) => (
          <div key={i} className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <input
              name="label"
              aria-label="名称"
              placeholder="名称，例如初试"
              maxLength={50}
              defaultValue={row.label}
              className="field col-span-2 sm:col-span-1"
            />
            <input
              name="start"
              aria-label="开始"
              placeholder="开始"
              defaultValue={row.start && timeText(row.start)}
              className="field"
            />
            <input
              name="end"
              aria-label="结束"
              placeholder="结束"
              defaultValue={row.end && timeText(row.end)}
              className="field"
            />
          </div>
        ))}
        <p className="text-xs text-muted-foreground">{TIME_HINT}；清空一行即删除该时间</p>
      </fieldset>
    );
  }
  if (field === "degrees") {
    const chosen = fields.degrees?.value ?? [];
    return (
      <fieldset>
        <legend className="mb-2 text-[13px] font-medium">招收类型</legend>
        <div className="flex gap-5">
          {Object.entries(DEGREES).map(([value, label]) => (
            <Checkbox
              key={value}
              name="degrees"
              value={value}
              defaultChecked={chosen.some((degree) => degree === value)}
            >
              {label}
            </Checkbox>
          ))}
        </div>
      </fieldset>
    );
  }
  if (field === "apply_url" || field === "quota") {
    return (
      <Field label={fieldLabel(field)} hint={CLEAR_HINT}>
        <input
          name="value"
          maxLength={field === "quota" ? 500 : 2000}
          defaultValue={fields[field]?.value}
          className="field"
        />
      </Field>
    );
  }
  return (
    <Field label={fieldLabel(field)} hint={`每行填写一项；${CLEAR_HINT}`}>
      <textarea
        name="value"
        rows={4}
        defaultValue={fields[field]?.value.join("\n")}
        className="field"
      />
    </Field>
  );
}

function Times({ hint, children }: { hint: string; children: ReactNode }) {
  return (
    <div>
      <div className="grid gap-3 sm:grid-cols-2">{children}</div>
      <p className="mt-1.5 text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}

function TimeInput({ name, label, value }: { name: string; label: string; value?: TimeValue }) {
  return (
    <Field label={label}>
      <input name={name} defaultValue={value && timeText(value)} className="field" />
    </Field>
  );
}
