import type { InferResponseType } from "hono/client";
import type { ReactNode } from "react";
import { Form, Link, useNavigation, useSearchParams } from "react-router";
import { cn } from "cn";
import type { createApi } from "../api.server.ts";
import { fieldLabel, formatValue } from "../../server/modules/programs/fields.ts";
import { FormMessage } from "./form.tsx";
import { Tag } from "./tags.tsx";
import { ChevronDown } from "./icons.tsx";
import { DateTime } from "./time.tsx";
import { Button, buttonVariants } from "./ui/button.tsx";
import { slideDetails } from "./ui/slide.ts";

type History = InferResponseType<
  ReturnType<typeof createApi>["programs"][":id"]["edits"]["$get"],
  200
>;
type Edit = History["edits"][number];
type Review = History["reviews"][number];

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
    <summary
      onClick={slideDetails}
      className="-mx-2 flex cursor-pointer list-none flex-wrap items-start gap-x-3 gap-y-0.5 rounded-lg px-2 py-1.5 outline-none hover:bg-accent/60 focus-visible:ring-3 focus-visible:ring-ring/25 [&::-webkit-details-marker]:hidden"
    >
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
