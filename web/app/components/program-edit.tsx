import type { InferResponseType } from "hono/client";
import type { ReactNode } from "react";
import { Form, Link, useNavigation, useSearchParams } from "react-router";
import { cn } from "~/cn";
import type { TimeValue } from "../../server/modules/programs/schemas.ts";
import type { createApi } from "../api.server.ts";
import { DEGREES, fieldLabel, formatValue, MODES } from "../fields.ts";
import { TIME_HINT, timeText } from "../time.ts";
import { Field, FormMessage } from "./form.tsx";
import { PROGRAM_KINDS, Tag } from "./tags.tsx";
import { ChevronDown } from "./icons.tsx";
import { DateTime } from "./time.tsx";
import { Button, buttonVariants } from "./ui/button.tsx";
import { Checkbox } from "./ui/checkbox.tsx";
import { Select } from "./ui/select.tsx";

type ProgramApi = ReturnType<typeof createApi>["programs"][":id"];
type Program = InferResponseType<ProgramApi["$get"], 200>;
type History = InferResponseType<ProgramApi["edits"]["$get"], 200>;
export type Edit = History["edits"][number];
type Review = History["reviews"][number];

// What a form edits: the program's name, cohort and kind, or one of its fields.
export type EditField =
  | "program"
  | "apply"
  | "apply_url"
  | "event"
  | "dates"
  | "degrees"
  | "majors"
  | "requirements"
  | "materials"
  | "assessment"
  | "quota"
  | "benefits"
  | "contacts";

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

// A program's edits, the latest first (design §12.4). Editors can revert each; admins can revert
// all someone's edits and take back their editing.
export function EditHistory({
  edits,
  reviews,
  thisYear,
  canEdit,
  canAdmin,
  error,
}: {
  edits: Edit[];
  reviews: Review[];
  thisYear: number;
  canEdit: boolean;
  canAdmin: boolean;
  error?: string;
}) {
  const busy = useNavigation().state !== "idle";
  const [search] = useSearchParams();
  const revoking = canAdmin
    ? edits.find((edit) => String(edit.user.id) === search.get("revoke"))
    : undefined;
  if (edits.length + reviews.length === 0) {
    return <p className="text-[13px] text-muted-foreground">暂无修改记录</p>;
  }
  // The reviews of disputes among the edits, by time.
  const entries = [
    ...edits.map((edit, i) => ({ at: edit.created_at, edit, i })),
    ...reviews.map((review) => ({ at: review.at, review })),
  ].toSorted((a, b) => b.at - a.at);
  return (
    <div className="space-y-3">
      <FormMessage error={error} />
      {revoking && (
        <Form
          method="post"
          preventScrollReset
          className="space-y-3 rounded-xl bg-destructive/8 p-4 text-sm"
        >
          <input type="hidden" name="intent" value="revoke" />
          <input type="hidden" name="user_id" value={revoking.user.id} />
          <p>
            确认撤销 {revoking.user.display_name}
            在所有项目上的全部修改，并收回其修改权限？撤销后又被他人修改过的字段将保留
          </p>
          <div className="flex gap-2">
            <Button size="sm" variant="destructive" disabled={busy}>
              确认撤销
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
      )}
      <ol className="relative space-y-1 border-l pl-5">
        {entries.map((entry) =>
          "review" in entry ? (
            <li key={`review-${entry.at}`} className="relative text-sm">
              <span
                aria-hidden="true"
                className="absolute top-3 -left-[24.5px] size-2 rounded-full border-2 border-card bg-tag-red ring-1 ring-tag-red"
              />
              <details className="group/entry">
                <EntryLine at={entry.review.at}>
                  <span className="font-medium">{entry.review.by.display_name}</span> 复核了争议：
                  {entry.review.result === "corrected" ? "已改正" : "确认没错"}
                </EntryLine>
                <p className="pt-1 pb-2 text-[13px] text-muted-foreground wrap-anywhere">
                  说明：{entry.review.note}
                </p>
              </details>
            </li>
          ) : (
            <EditEntry
              key={entry.edit.id}
              edit={entry.edit}
              latestOfUser={
                edits.findIndex((item) => item.user.id === entry.edit.user.id) === entry.i
              }
              thisYear={thisYear}
              canEdit={canEdit}
              canAdmin={canAdmin}
              busy={busy}
            />
          ),
        )}
      </ol>
    </div>
  );
}

function EditEntry({
  edit,
  latestOfUser,
  thisYear,
  canEdit,
  canAdmin,
  busy,
}: {
  edit: Edit;
  latestOfUser: boolean;
  thisYear: number;
  canEdit: boolean;
  canAdmin: boolean;
  busy: boolean;
}) {
  return (
    <li className="relative text-sm">
      <span
        aria-hidden="true"
        className="absolute top-3 -left-[24.5px] size-2 rounded-full border-2 border-card bg-input ring-1 ring-input"
      />
      <EditDetails edit={edit} thisYear={thisYear}>
        {(canEdit || canAdmin) && (
          <div className="flex flex-wrap gap-1">
            {canEdit && !edit.reverted && (
              <Form method="post" preventScrollReset>
                <input type="hidden" name="intent" value="revert" />
                <input type="hidden" name="edit_id" value={edit.id} />
                <Button variant="ghost" size="xs" disabled={busy} className="-ml-2">
                  撤销此修改
                </Button>
              </Form>
            )}
            {/* Once a person, at their latest edit. */}
            {canAdmin && latestOfUser && (
              <Link
                to={`?revoke=${edit.user.id}#edits`}
                replace
                preventScrollReset
                className={buttonVariants({
                  variant: "ghost",
                  size: "xs",
                  className: "text-destructive hover:text-destructive",
                })}
              >
                撤销此人的全部修改
              </Link>
            )}
          </div>
        )}
      </EditDetails>
    </li>
  );
}

// An edit as a program's history and the site's list show it: closed, one line of who changed
// what and when; open, what it was and became, and why. The site's list names the program, with
// a link to its history; `children` are what may be done to the edit.
export function EditDetails({
  edit,
  thisYear,
  program,
  children,
}: {
  edit: Edit;
  thisYear: number;
  program?: { id: number; name: string; school: string; college: string };
  children?: ReactNode;
}) {
  return (
    <details className="group/entry">
      <EntryLine at={edit.created_at}>
        <span className="font-medium">{edit.user.display_name}</span>{" "}
        {edit.reverts_id === null ? "修改了" : "撤销了"}
        {program && (
          <>
            {" "}
            <Link to={`/programs/${program.id}#edits`} className="link">
              {program.name}
            </Link>{" "}
            的
          </>
        )}
        {fieldLabel(edit.field)}
        {edit.reverts_id !== null && "的修改"}
        {edit.reverted && (
          <Tag color="gray" className="ml-2">
            已撤销
          </Tag>
        )}
      </EntryLine>
      <div className="space-y-1.5 pt-1 pb-2">
        <p className="text-xs text-subtle-foreground">
          {program && `${program.school} ${program.college}　`}#{edit.id}
          {edit.reverts_id !== null && `　撤销的是 #${edit.reverts_id}`}
          {edit.via === "agent" && "　通过 Agent"}
        </p>
        <EditChange edit={edit} thisYear={thisYear} />
        {children}
      </div>
    </details>
  );
}

// An entry of the history, closed: what happened, when, and a mark that it opens. A link in it
// opens the link, not the entry. Phones put when beneath, leaving the line its width.
function EntryLine({ at, children }: { at: number; children: ReactNode }) {
  return (
    <summary className="-mx-2 flex cursor-pointer list-none flex-wrap items-start gap-x-3 gap-y-0.5 rounded-lg px-2 py-1.5 outline-none hover:bg-accent/60 focus-visible:ring-3 focus-visible:ring-ring/25 [&::-webkit-details-marker]:hidden">
      <span className="min-w-0 flex-1 text-pretty text-muted-foreground [&>.font-medium]:text-foreground">
        {children}
      </span>
      <span className="shrink-0 text-xs leading-5 text-subtle-foreground tabular-nums max-sm:order-last max-sm:basis-full">
        <DateTime value={at} />
      </span>
      <ChevronDown className="mt-0.5 size-4 shrink-0 text-subtle-foreground transition-transform duration-200 group-open/entry:rotate-180" />
    </summary>
  );
}

// What an edit changed, and why.
function EditChange({ edit, thisYear }: { edit: Edit; thisYear: number }) {
  return (
    <>
      <div className="grid grid-cols-[3rem_minmax(0,1fr)] gap-x-2 gap-y-1 rounded-xl bg-muted/70 px-3 py-2 text-[13px] leading-relaxed">
        <span className="text-muted-foreground">修改前</span>
        <span
          className={cn(
            "text-muted-foreground wrap-anywhere",
            edit.old_value !== null && "line-through decoration-1",
          )}
        >
          {formatValue(edit.field, edit.old_value, thisYear)}
        </span>
        <span className="text-muted-foreground">修改后</span>
        <span className="wrap-anywhere">{formatValue(edit.field, edit.new_value, thisYear)}</span>
      </div>
      {edit.reason !== null && (
        <p className="text-[13px] text-muted-foreground wrap-anywhere">
          {edit.feedback_id !== null && (
            <>
              照
              <Link to={`/feedback/${edit.feedback_id}`} className="link">
                修改申请 #{edit.feedback_id}
              </Link>
              　
            </>
          )}
          理由：{edit.reason}
          {edit.basis !== null && (
            <>
              　依据：
              <Basis basis={edit.basis} />
            </>
          )}
        </p>
      )}
    </>
  );
}

// A link when it is one, and text otherwise.
function Basis({ basis }: { basis: string }) {
  if (!/^https?:\/\//.test(basis)) return basis;
  return (
    <a href={basis} target="_blank" rel="nofollow noopener" className="link break-all">
      {basis}
    </a>
  );
}
