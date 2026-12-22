import type { InferResponseType } from "hono/client";
import { useState } from "react";
import { Form, Link, useNavigation } from "react-router";
import { fieldLabel, formatValue, placesOf } from "../../server/modules/programs/fields.ts";
import type { createApi } from "../api.server.ts";
import { FieldInputs, placesNow, type Program } from "./field-input.tsx";
import { Field, FormMessage } from "./form.tsx";
import { Tag, type TagColor } from "./tags.tsx";
import { DateTime } from "./time.tsx";
import { Button, buttonVariants } from "./ui/button.tsx";
import { Select } from "./ui/select.tsx";

type ProgramApi = ReturnType<typeof createApi>["programs"][":id"];
export type Feedback = InferResponseType<ProgramApi["feedback"]["$get"], 200>["feedback"][number];

// Feedback on a program (design §12.1): what is wrong, or what it should be, about one place.

// Opens the form for a field, or for the program as a whole with "program".
export function FeedbackLink({ group }: { group: string }) {
  return (
    <Link
      to={`?feedback=${group}`}
      replace
      preventScrollReset
      className={buttonVariants({ variant: "ghost", size: "xs", className: "-my-1" })}
    >
      反馈
    </Link>
  );
}

// The places a field's feedback can be about: each part of one made of parts.
function choicesOf(group: string, program: Program): { field: string | null; label: string }[] {
  const fields =
    group === "dates"
      ? program.fields.map(({ field }) => field).filter((field) => field.startsWith("dates:"))
      : placesOf(group);
  const choices = fields.map((field) => ({ field, label: fieldLabel(field) }));
  return group === "program" ? [{ field: null, label: "整个项目" }, ...choices] : choices;
}

// The form: which place, whether it is just wrong or should be something else, and why. Its
// inputs' names are what program-edit.server.ts reads. Editors can edit instead.
export function FeedbackForm({
  group,
  program,
  canEdit,
  error,
}: {
  group: string;
  program: Program;
  canEdit: boolean;
  error?: string;
}) {
  const busy = useNavigation().state !== "idle";
  const places = choicesOf(group, program);
  const [place, setPlace] = useState(places[0]?.field ?? null);
  const [kind, setKind] = useState<"problem" | "edit">("problem");
  const editing = kind === "edit" && place !== null;
  return (
    <Form method="post" preventScrollReset className="card space-y-4 p-4 text-sm sm:p-5">
      <input type="hidden" name="intent" value="feedback" />
      <input type="hidden" name="group" value={group} />
      {places.length > 1 && (
        <div className="space-y-1.5">
          <span className="block text-[13px] font-medium">说的是哪一处</span>
          <Select
            name="field"
            aria-label="说的是哪一处"
            value={place ?? ""}
            onValueChange={(value) => setPlace(value || null)}
            options={places.map((p) => ({ value: p.field ?? "", label: p.label }))}
            className="sm:w-48"
          />
        </div>
      )}
      {places.length === 1 && <input type="hidden" name="field" value={place ?? ""} />}
      {place !== null && (
        <fieldset className="flex flex-wrap gap-x-5 gap-y-2">
          <legend className="sr-only">反馈的种类</legend>
          {(
            [
              ["problem", "这里不对"],
              ["edit", "应该改成"],
            ] as const
          ).map(([value, label]) => (
            <label key={value} className="flex items-center gap-1.5 text-[13px]">
              <input
                type="radio"
                name="kind"
                value={value}
                checked={kind === value}
                onChange={() => setKind(value)}
                className="accent-primary"
              />
              {label}
            </label>
          ))}
        </fieldset>
      )}
      {editing && <FieldInputs key={place} fields={[place]} now={placesNow(program)} />}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={editing ? "理由" : "哪里不对"}>
          <input
            name="reason"
            required
            maxLength={500}
            placeholder={editing ? "例如：补充通知调整了截止时间" : "例如：截止和原文对不上"}
            className="field"
          />
        </Field>
        <Field
          label={editing ? "依据" : "依据（选填）"}
          hint="原文或截图的链接，或者写明在哪看到的"
        >
          <input name="basis" required={editing} maxLength={2000} className="field" />
        </Field>
      </div>
      <FormMessage error={error} />
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={busy || places.length === 0}>
          {busy ? "正在提交…" : editing ? "提交修改申请" : "提交反馈"}
        </Button>
        <Link
          to="."
          replace
          preventScrollReset
          className={buttonVariants({ variant: "outline", size: "sm" })}
        >
          取消
        </Link>
        {canEdit && (
          <Link
            to={`?edit=${group}`}
            replace
            preventScrollReset
            className="link ml-auto text-[13px]"
          >
            也可以直接修改
          </Link>
        )}
      </div>
    </Form>
  );
}

export const FEEDBACK_STATUSES: Record<Feedback["status"], { label: string; color: TagColor }> = {
  pending: { label: "待处理", color: "amber" },
  accepted: { label: "已处理", color: "green" },
  rejected: { label: "未采纳", color: "gray" },
  withdrawn: { label: "已撤回", color: "gray" },
};

// What one said, and what it asks the place to be.
export function FeedbackBody({ feedback, thisYear }: { feedback: Feedback; thisYear: number }) {
  return (
    <div className="space-y-1 text-[13px]">
      <p className="flex flex-wrap items-center gap-2">
        <Tag color={feedback.kind === "edit" ? "blue" : "orange"}>
          {feedback.kind === "edit" ? "应该改成" : "这里不对"}
        </Tag>
        <span className="font-medium">
          {feedback.field === null ? "整个项目" : fieldLabel(feedback.field)}
        </span>
      </p>
      {feedback.kind === "edit" && feedback.field !== null && (
        <p>
          <span className="text-muted-foreground">改成：</span>
          {formatValue(feedback.field, feedback.proposed_value, thisYear)}
        </p>
      )}
      <p className="text-pretty wrap-anywhere">
        <span className="text-muted-foreground">
          {feedback.kind === "edit" ? "理由：" : "说明："}
        </span>
        {feedback.reason}
      </p>
      {feedback.basis && (
        <p className="wrap-anywhere">
          <span className="text-muted-foreground">依据：</span>
          {/^https?:\/\//.test(feedback.basis) ? (
            <a href={feedback.basis} target="_blank" rel="nofollow noopener" className="link">
              {feedback.basis}
            </a>
          ) : (
            feedback.basis
          )}
        </p>
      )}
    </div>
  );
}

// The program's feedback waiting, so no one gives the same again; one's own can be withdrawn.
export function WaitingFeedback({
  feedback,
  me,
  thisYear,
}: {
  feedback: Feedback[];
  me: number | undefined;
  thisYear: number;
}) {
  const busy = useNavigation().state !== "idle";
  if (feedback.length === 0) {
    return <p className="text-[13px] text-muted-foreground">没有待处理的反馈</p>;
  }
  return (
    <ol className="space-y-3">
      {feedback.map((f) => (
        <li key={f.id} className="space-y-1.5 border-b pb-3 last:border-0 last:pb-0">
          <FeedbackBody feedback={f} thisYear={thisYear} />
          <div className="flex flex-wrap items-center gap-x-2 text-xs text-subtle-foreground">
            {f.user.display_name}
            <DateTime value={f.created_at} />
            {f.via === "agent" && "通过 Agent"}
            {f.user.id === me && (
              <Form method="post" preventScrollReset className="ml-auto">
                <input type="hidden" name="intent" value="withdraw_feedback" />
                <input type="hidden" name="feedback_id" value={f.id} />
                <Button variant="ghost" size="xs" disabled={busy}>
                  撤回
                </Button>
              </Form>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}
