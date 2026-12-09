import type { InferResponseType } from "hono/client";
import { useId, type ReactNode } from "react";
import {
  data,
  Form,
  Link,
  redirect,
  useNavigation,
  useRouteLoaderData,
  useSearchParams,
} from "react-router";
import { ApplicationForm } from "~/components/application";
import { Dropdown, menuItem } from "~/components/disclosure";
import { Field, FormMessage } from "~/components/form";
import { Ellipsis, ExternalLink } from "~/components/icons";
import { Facts, Page, Panel } from "~/components/page";
import { CollegeLink } from "~/components/college-link";
import { SchoolLogo } from "~/components/school-logo";
import { FeedbackForm, FeedbackLink, WaitingFeedback, type Feedback } from "~/components/feedback";
import { MembersOnly } from "~/components/members-only";
import { EditForm, EditLink, type EditField } from "~/components/program-edit";
import { EditHistory } from "~/components/program-history";
import { ApplyDeadline, ApplyStart, Missing, ProgramStatus } from "~/components/program";
import { Subscribe } from "~/components/subscribe";
import { KindTag, RoleTag, STAGES, Tag, TierTag } from "~/components/tags";
import { DateTime } from "~/components/time";
import { Button, buttonVariants } from "~/components/ui/button";
import { useSlide } from "~/components/ui/slide";
import { cn } from "cn";
import { formText } from "../admin.server.ts";
import { apiContext, type createApi } from "../api.server.ts";
import { readApi, readIfMember } from "../api.ts";
import { DEGREES, fieldLabel, LISTS, MODES } from "../fields.ts";
import { editValues, feedbackValue, FormError } from "../program-edit.server.ts";
import type { loader as rootLoader } from "../root.tsx";
import { applicationsOf, subscribedTo } from "../table-cache.ts";
import { useNow } from "../time.ts";
import { beijingYear, formatApply, formatWindow } from "../../server/modules/programs/time.ts";
import type { Route } from "./+types/program-detail.ts";

type ProgramApi = ReturnType<typeof createApi>["programs"][":id"];
type Program = InferResponseType<ProgramApi["$get"], 200>;
type Version = InferResponseType<ProgramApi["versions"]["$get"], 200>["versions"][number];
type History = InferResponseType<ProgramApi["edits"]["$get"], 200>;
type Fields = Program["fields"];
// What every field and part has besides its value.
type Support = Pick<NonNullable<Fields["quota"]>, "evidence" | "version">;
type FieldRow = {
  field: EditField;
  label: string;
  value: ReactNode;
  parts: [string | null, Support | undefined][];
};

// Fields the notices didn't state show only to editors, to fill in.
function stated(row: FieldRow) {
  return row.parts.some(([, part]) => part !== undefined);
}

export function meta({ loaderData }: Route.MetaArgs) {
  const { program } = loaderData;
  return [{ title: `${program.name} · ${program.school.name} · 鼠钟` }];
}

export async function loader({ params, context }: Route.LoaderArgs) {
  const api = context.get(apiContext);
  const param = { id: params.id };
  const [res, versions, history, feedback, subscribed, applications] = await Promise.all([
    api.programs[":id"].$get({ param }),
    api.programs[":id"].versions.$get({ param }),
    api.programs[":id"].edits.$get({ param }),
    api.programs[":id"].feedback.$get({ param }),
    subscribedTo(api),
    applicationsOf(api),
  ]);
  const id = Number(params.id);
  // A merged program's page is the one it went into (design §12.2).
  if (res.status === 308) return redirect(`/programs/${(await res.json()).merged_into}`, 301);
  return {
    program: await readApi<Program>(res),
    versions: (await readApi<{ versions: Version[] }>(versions)).versions,
    // Who edited and who said what are for members only.
    history: await readIfMember<History>(history),
    feedback: (await readIfMember<{ feedback: Feedback[] }>(feedback))?.feedback ?? null,
    subscribed: subscribed.includes(id),
    application: id in applications ? applications[id] : null,
    thisYear: beijingYear(new Date()),
    now: Math.floor(Date.now() / 1000),
  };
}

export async function action({ request, params, context }: Route.ActionArgs) {
  const api = context.get(apiContext);
  const form = await request.formData();
  const intent = formText(form, "intent");
  const param = { id: params.id };
  if (intent === "edit") {
    const field = formText(form, "field");
    let values;
    try {
      values = editValues(field, form);
    } catch (error) {
      if (error instanceof FormError) return data({ intent, field, error: error.message }, 400);
      throw error;
    }
    const json = { ...values, reason: formText(form, "reason"), basis: formText(form, "basis") };
    const res = await api.programs[":id"].$patch({ param, json });
    if (res.status !== 200) {
      return data({ intent, field, error: (await res.json()).error.message }, res.status);
    }
    return redirect(`/programs/${params.id}`);
  }
  if (intent === "feedback") {
    const group = formText(form, "group");
    const field = formText(form, "field") || null;
    const reason = formText(form, "reason");
    const basis = formText(form, "basis").trim();
    let json;
    try {
      json =
        field !== null && formText(form, "kind") === "edit"
          ? { kind: "edit" as const, field, value: feedbackValue(field, form), reason, basis }
          : { kind: "problem" as const, field, reason, basis: basis || null };
    } catch (error) {
      if (error instanceof FormError)
        return data({ intent, field: group, error: error.message }, 400);
      throw error;
    }
    const res = await api.programs[":id"].feedback.$post({ param, json });
    if (res.status !== 201) {
      return data({ intent, field: group, error: (await res.json()).error.message }, res.status);
    }
    return redirect(`/programs/${params.id}#feedback`);
  }
  if (intent === "withdraw_feedback") {
    const res = await api.feedback[":id"].$delete({ param: { id: formText(form, "feedback_id") } });
    if (res.status === 204) return redirect(`/programs/${params.id}#feedback`);
    return data({ intent, field: null, error: (await res.json()).error.message }, res.status);
  }
  if (intent === "delete") {
    const json = { reason: formText(form, "reason") };
    const res = await api.programs[":id"].$delete({ param, json });
    if (res.status === 204) return redirect("/");
    return data({ intent, field: null, error: (await res.json()).error.message }, res.status);
  }
  if (intent !== "verify" && intent !== "revert" && intent !== "revoke") {
    throw data("不支持的操作", { status: 400 });
  }
  const res = await (intent === "verify"
    ? api.programs[":id"].verify.$post({ param })
    : intent === "revert"
      ? api.edits[":id"].revert.$post({ param: { id: formText(form, "edit_id") } })
      : api.admin.users[":id"]["revoke-edits"].$post({ param: { id: formText(form, "user_id") } }));
  // Back to the page without the form or confirmation the address opened.
  if (res.status === 200 || res.status === 204) return redirect(`/programs/${params.id}`);
  return data({ intent, field: null, error: (await res.json()).error.message }, res.status);
}

export default function ProgramDetail({ loaderData, actionData }: Route.ComponentProps) {
  const { program, versions, history, feedback, thisYear } = loaderData;
  const { school, college, notice, verified } = program;
  const now = useNow(loaderData.now);
  const me = useRouteLoaderData<typeof rootLoader>("root")?.me;
  // Guests and frozen accounts only read (design §6.2).
  const member = me && !me.frozen ? me : null;
  const can = member?.can;
  const [search] = useSearchParams();
  const editing = can?.edit ? search.get("edit") : null;
  // Muted members only read what others said (design §12.1).
  const mayGive = member !== null && !member.muted;
  const giving = mayGive ? search.get("feedback") : null;
  // Every member keeps their own record of applying.
  const recording = member !== null && search.get("edit") === "application";
  const { application } = loaderData;
  const rows = rowsOf(program.fields, thisYear, Boolean(can?.edit));
  const apply = program.fields.apply;
  const applyValue = apply
    ? { start: apply.start?.value, end: apply.end?.value, rolling: apply.rolling?.value }
    : null;
  const applyUrl = program.fields.apply_url?.value;
  const { event } = program.fields;
  const formError = (field: string) =>
    actionData?.intent === "edit" && actionData.field === field ? actionData.error : undefined;
  const feedbackError = (group: string) =>
    actionData?.intent === "feedback" && actionData.field === group ? actionData.error : undefined;
  return (
    <Page
      title={program.name}
      crumbs={[
        { to: "/", label: "项目总表" },
        { to: `/colleges/${college.id}`, label: `${school.name} ${college.name}` },
      ]}
      logo={<SchoolLogo school={school} size="lg" />}
      meta={
        <>
          <CollegeLink school={school} college={college} />
          <TierTag tier={school.tier} />
          <span>{program.cohort} 届</span>
          <KindTag kind={program.kind} />
          {verified && <Tag color="green">已核对</Tag>}
          {program.disputed && <Tag color="red">有争议</Tag>}
          {notice.removed && <Tag color="gray">原文已删除</Tag>}
        </>
      }
      actions={
        // Where the notice is and where to apply, then one's own: a row of each on phones.
        <>
          <div className="flex gap-2 max-sm:w-full">
            <a
              href={notice.url}
              target="_blank"
              rel="nofollow noopener"
              className={buttonVariants({
                variant: applyUrl ? "outline" : "default",
                className: "max-sm:flex-1",
              })}
            >
              查看通知原文
              <ExternalLink />
            </a>
            {applyUrl && (
              <a
                href={applyUrl}
                target="_blank"
                rel="nofollow noopener"
                className={buttonVariants({ className: "max-sm:flex-1" })}
              >
                报名入口
                <ExternalLink />
              </a>
            )}
          </div>
          <div className="flex gap-2 max-sm:w-full">
            <Subscribe program={program} subscribed={loaderData.subscribed} outlined />
            {!member && (
              <MembersOnly className={buttonVariants({ variant: "outline" })}>记报名</MembersOnly>
            )}
            {member && !recording && (
              <Link
                to="?edit=application"
                replace
                preventScrollReset
                aria-label={
                  application ? `报名进度：${STAGES[application.stage].label}` : undefined
                }
                // The one that gives way on a narrow phone, so the menu stays on screen.
                className={buttonVariants({
                  variant: "outline",
                  className: "max-sm:min-w-0 max-sm:shrink",
                })}
              >
                <span className="truncate">
                  {application ? (
                    <>
                      <span className="max-sm:hidden">报名进度：</span>
                      {STAGES[application.stage].label}
                    </>
                  ) : (
                    "记报名"
                  )}
                </span>
              </Link>
            )}
            {(mayGive || can?.edit) && (
              <div className="max-sm:ml-auto">
                <Dropdown
                  label="更多操作"
                  align="end"
                  className="min-w-36"
                  triggerClassName={buttonVariants({ variant: "outline", size: "icon" })}
                  trigger={<Ellipsis className="size-4.5" />}
                >
                  {mayGive && (
                    <Link to="?feedback=program" replace preventScrollReset className={menuItem}>
                      反馈
                    </Link>
                  )}
                  {can?.edit && (
                    <Link to="?edit=program" replace preventScrollReset className={menuItem}>
                      修改基本信息
                    </Link>
                  )}
                  {can?.admin && (
                    <Link
                      to="?delete"
                      replace
                      preventScrollReset
                      className={cn(menuItem, "text-destructive")}
                    >
                      删除项目
                    </Link>
                  )}
                </Dropdown>
              </div>
            )}
          </div>
        </>
      }
    >
      {recording && (
        <div className="card p-4 sm:p-5">
          <ApplicationForm
            programId={program.id}
            application={application}
            next={`/programs/${program.id}`}
            cancel={
              <Link
                to="."
                replace
                preventScrollReset
                className={buttonVariants({ variant: "outline", size: "sm" })}
              >
                取消
              </Link>
            }
          />
        </div>
      )}
      {program.disputed && (
        <p
          role="note"
          className="rounded-xl bg-destructive/8 px-4 py-3 text-[13px] text-pretty sm:px-5"
        >
          <span className="font-medium text-destructive">有争议：</span>
          有几个人反馈这里可能有错，请以原文为准
        </p>
      )}
      {can?.admin && search.has("delete") && (
        <DeleteForm error={actionData?.intent === "delete" ? actionData.error : undefined} />
      )}
      {editing === "program" && (
        <EditForm field="program" program={program} error={formError("program")} />
      )}
      {giving === "program" && (
        <FeedbackForm
          group="program"
          program={program}
          canEdit={Boolean(can?.edit)}
          error={feedbackError("program")}
        />
      )}
      <Facts
        items={[
          { label: "报名开始", value: <ApplyStart apply={applyValue} thisYear={thisYear} /> },
          { label: "报名截止", value: <ApplyDeadline apply={applyValue} thisYear={thisYear} /> },
          { label: "报名状态", value: <ProgramStatus program={program} now={now} /> },
          {
            label: "活动时间",
            value: event ? (
              formatWindow({ start: event.start?.value, end: event.end?.value }, thisYear) || (
                <Missing />
              )
            ) : (
              <Missing />
            ),
          },
        ]}
      />
      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_21rem]">
        <div className="min-w-0 space-y-5">
          <Panel title="项目信息" flush>
            {rows.length === 0 ? (
              <p className="px-4 py-4 text-[13px] text-muted-foreground sm:px-5">
                尚未从通知中整理出项目信息
              </p>
            ) : (
              <dl className="divide-y">
                {rows.map((row) => (
                  <div
                    key={row.field}
                    className="relative px-4 py-3.5 sm:grid sm:grid-cols-[6.5rem_minmax(0,1fr)] sm:gap-4 sm:px-5"
                  >
                    <dt className="text-[13px] text-muted-foreground sm:pt-px">{row.label}</dt>
                    <dd className="mt-1 min-w-0 text-sm sm:mt-0">
                      {editing === row.field ? (
                        <EditForm
                          field={row.field}
                          program={program}
                          error={formError(row.field)}
                        />
                      ) : giving === row.field ? (
                        <FeedbackForm
                          group={row.field}
                          program={program}
                          canEdit={Boolean(can?.edit)}
                          error={feedbackError(row.field)}
                        />
                      ) : (
                        <FieldValue
                          row={row}
                          versions={versions}
                          actions={
                            <>
                              {mayGive && stated(row) && <FeedbackLink group={row.field} />}
                              {can?.edit && <EditLink field={row.field} />}
                            </>
                          }
                        />
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
          </Panel>
          {history && (
            <Panel id="edits" title="修改记录">
              <EditHistory
                edits={history.edits}
                reviews={history.reviews}
                thisYear={thisYear}
                canEdit={Boolean(can?.edit)}
                canAdmin={Boolean(can?.admin)}
                error={
                  actionData?.intent === "revert" || actionData?.intent === "revoke"
                    ? actionData.error
                    : undefined
                }
              />
            </Panel>
          )}
        </div>
        <aside className="space-y-5">
          {feedback && (
            <Panel
              id="feedback"
              title={`待处理的反馈${feedback.length > 0 ? `（${feedback.length}）` : ""}`}
              help="别人说过的问题，不用再提"
            >
              <WaitingFeedback feedback={feedback} me={me?.id} thisYear={thisYear} />
              {actionData?.intent === "withdraw_feedback" && (
                <FormMessage error={actionData.error} />
              )}
            </Panel>
          )}
          {can?.edit && (
            <Panel title="核对">
              {verified ? (
                <p className="text-[13px] text-muted-foreground">
                  {verified.by} 已于 <DateTime value={verified.at} /> 核对全部字段
                </p>
              ) : (
                <Form method="post" preventScrollReset className="space-y-3">
                  <input type="hidden" name="intent" value="verify" />
                  <p className="text-[13px] text-muted-foreground">
                    对照原文核对全部字段后再标记，出现新版本或有人修改后标记自动取消
                  </p>
                  <Button size="sm" variant="outline">
                    标记为已核对
                  </Button>
                  {actionData?.intent === "verify" && <FormMessage error={actionData.error} />}
                </Form>
              )}
            </Panel>
          )}
          <Panel title="版本记录" flush>
            <ol className="divide-y">
              {versions.map((version) => (
                <li key={version.number} className="px-4 py-3 text-sm sm:px-5">
                  <p className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">第 {version.number} 版</span>
                    <RoleTag role={version.role} />
                    {version.notice.removed && <Tag color="gray">原文已删除</Tag>}
                  </p>
                  <p className="mt-1 text-[13px] text-pretty">
                    <a
                      href={version.notice.url}
                      target="_blank"
                      rel="nofollow noopener"
                      className="link"
                    >
                      {version.notice.title}
                    </a>
                  </p>
                  {/* The first version brings every field, so only later ones say which. */}
                  {version.number > 1 && version.changes.length > 0 && (
                    <p className="mt-1 text-[13px] text-muted-foreground">
                      更新字段：{version.changes.map(fieldLabel).join("、")}
                    </p>
                  )}
                  <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    {version.notice.published_on && (
                      <span>发布于 {version.notice.published_on}</span>
                    )}
                    <span>
                      抓取于 <DateTime value={version.snapshot.fetched_at} />
                    </span>
                    <Link to={`/snapshots/${version.snapshot.id}`} className="link">
                      查看快照
                      {version.attachments.length > 0 && `及 ${version.attachments.length} 个附件`}
                    </Link>
                  </p>
                </li>
              ))}
            </ol>
          </Panel>
        </aside>
      </div>
    </Page>
  );
}

// A field's value, with what can be done about it on the right: its sentences from the notice,
// which open beneath it, then feedback and editing.
function FieldValue({
  row,
  versions,
  actions,
}: {
  row: FieldRow;
  versions: Version[];
  actions: ReactNode;
}) {
  const { open, opened, toggle, box } = useSlide<HTMLDivElement>(false);
  const id = useId();
  return (
    <>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 leading-relaxed">{stated(row) ? row.value : <Missing />}</div>
        {/* Phones put them on the line of the field's name, leaving its value the width. */}
        <div className="flex shrink-0 gap-0.5 max-sm:absolute max-sm:top-2 max-sm:right-2.5">
          {stated(row) && (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={id}
              aria-label="原文证据"
              onClick={toggle}
              className={buttonVariants({
                variant: "ghost",
                size: "xs",
                className: "-my-1 aria-expanded:bg-accent aria-expanded:text-foreground",
              })}
            >
              原文
            </button>
          )}
          {actions}
        </div>
      </div>
      {/* flow-root keeps the panel's margin inside the box, so the gap above it slides too. */}
      <div ref={box} id={id} hidden={!open} className="flow-root">
        {opened && <Evidence parts={row.parts} versions={versions} />}
      </div>
    </>
  );
}

// Each part's sentences from the notice, and which version they came from. Parts that rest on the
// same sentences of the same version, as an event's dates and place often do, show them once.
function Evidence({ parts, versions }: { parts: FieldRow["parts"]; versions: Version[] }) {
  // Only members see the records of edits.
  const me = useRouteLoaderData<typeof rootLoader>("root")?.me;
  const groups: { key: string; labels: string[]; part: Support }[] = [];
  for (const [label, part] of parts) {
    if (!part) continue;
    const key = JSON.stringify([part.evidence, part.version?.number]);
    const group = groups.find((item) => item.key === key);
    if (!group) groups.push({ key, labels: label ? [label] : [], part });
    else if (label) group.labels.push(label);
  }
  return (
    <div className="mt-2.5 space-y-2.5 rounded-xl bg-muted/70 p-3">
      {groups.map(({ key, labels, part }) => {
        const from = part.version;
        const files = from && versions.find((item) => item.number === from.number)?.attachments;
        return (
          <div key={key} className="space-y-1.5">
            {groups.length > 1 && (
              <p className="text-xs font-medium text-muted-foreground">{labels.join("、")}</p>
            )}
            {part.evidence.map(({ quote, attachment }) => (
              <blockquote
                key={quote}
                className="border-l-2 border-primary/50 pl-3 text-[13px] leading-relaxed text-pretty"
              >
                {quote}
                {attachment !== undefined && (
                  <span className="text-muted-foreground">
                    （附件：
                    {files?.find((item) => item.position === attachment)?.name ??
                      `第 ${attachment + 1} 个`}
                    ）
                  </span>
                )}
              </blockquote>
            ))}
            <p className="text-xs text-muted-foreground">
              {from ? (
                <>
                  出自第 {from.number} 版：
                  <Link to={`/snapshots/${from.snapshot_id}`} className="link">
                    {from.notice.title}
                  </Link>
                </>
              ) : (
                <>
                  来自人工修改
                  {me && !me.frozen && (
                    <>
                      ，详见
                      <a href="#edits" className="link">
                        修改记录
                      </a>
                    </>
                  )}
                </>
              )}
            </p>
          </div>
        );
      })}
    </div>
  );
}

function List({ items }: { items: string[] }) {
  return (
    <ul className="list-disc space-y-0.5 pl-4.5 marker:text-subtle-foreground">
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  );
}

// The fields in the order of design §8.2. Editors also get the ones not stated, to fill in.
function rowsOf(fields: Fields, thisYear: number, editor: boolean) {
  const rows: FieldRow[] = [];
  const add = (row: FieldRow) => {
    if (editor || stated(row)) rows.push(row);
  };
  const { apply, apply_url, event, dates, degrees, quota } = fields;
  const list = (field: (typeof LISTS)[number]) => {
    const value = fields[field];
    add({
      field,
      label: fieldLabel(field),
      value: value && <List items={value.value} />,
      parts: [[null, value]],
    });
  };
  add({
    field: "apply",
    label: "报名时间",
    value:
      apply &&
      formatApply(
        { start: apply.start?.value, end: apply.end?.value, rolling: apply.rolling?.value },
        thisYear,
      ),
    parts: [
      ["开始", apply?.start],
      ["截止", apply?.end],
      ["额满即止", apply?.rolling],
    ],
  });
  add({
    field: "apply_url",
    label: fieldLabel("apply_url"),
    value: apply_url && (
      <a href={apply_url.value} target="_blank" rel="nofollow noopener" className="link break-all">
        {apply_url.value.replace(/^mailto:/, "")}
      </a>
    ),
    parts: [[null, apply_url]],
  });
  add({
    field: "event",
    label: "活动安排",
    value:
      event &&
      [
        formatWindow({ start: event.start?.value, end: event.end?.value }, thisYear),
        event.mode && MODES[event.mode.value],
        event.place?.value,
      ]
        .filter(Boolean)
        .join("，"),
    parts: [
      ["开始", event?.start],
      ["结束", event?.end],
      ["形式", event?.mode],
      ["地点", event?.place],
    ],
  });
  add({
    field: "dates",
    label: "其他时间安排",
    value: dates && (
      <ul className="space-y-0.5">
        {dates.map((date) => (
          <li key={date.label}>
            {date.label}：{formatWindow(date.value, thisYear)}
          </li>
        ))}
      </ul>
    ),
    parts: (dates ?? []).map((date) => [date.label, date]),
  });
  add({
    field: "degrees",
    label: fieldLabel("degrees"),
    value: degrees && degrees.value.map((degree) => DEGREES[degree]).join("、"),
    parts: [[null, degrees]],
  });
  list("majors");
  list("requirements");
  list("materials");
  list("assessment");
  add({ field: "quota", label: fieldLabel("quota"), value: quota?.value, parts: [[null, quota]] });
  list("benefits");
  list("contacts");
  return rows;
}

// For a program that shouldn't be there, such as one made from a notice that isn't about
// admissions. The address asks for the confirmation, as for revoking someone's edits.
function DeleteForm({ error }: { error?: string }) {
  const busy = useNavigation().state !== "idle";
  return (
    <Form method="post" preventScrollReset className="card space-y-3 p-4 sm:p-5">
      <input type="hidden" name="intent" value="delete" />
      <p className="text-[13px] text-muted-foreground">
        删除后项目不再显示，待审核条目一并关闭；版本、快照和修改记录保留
      </p>
      <Field label="删除理由">
        <input
          name="reason"
          required
          maxLength={500}
          placeholder="例如：不属于招生通知"
          className="field"
        />
      </Field>
      <FormMessage error={error} />
      <div className="flex gap-2">
        <Button size="sm" variant="destructive" disabled={busy}>
          {busy ? "正在删除…" : "确认删除"}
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
