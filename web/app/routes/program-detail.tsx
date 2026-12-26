import type { InferResponseType } from "hono/client";
import { useId, type ReactNode } from "react";
import { data, Form, Link, redirect, useRouteLoaderData, useSearchParams } from "react-router";
import { ApplicationForm } from "~/components/application";
import { Dropdown, menuItem } from "~/components/disclosure";
import { FormMessage } from "~/components/form";
import { Ellipsis, ExternalLink } from "~/components/icons";
import { Facts, Page, Panel } from "~/components/page";
import { CollegeLink } from "~/components/college-link";
import { SchoolLogo } from "~/components/school-logo";
import { FeedbackForm, FeedbackLink, WaitingFeedback, type Feedback } from "~/components/feedback";
import { MembersOnly } from "~/components/members-only";
import { type Program, valueOf } from "~/components/field-input";
import { DeleteForm, MergeForm } from "~/components/program-remove";
import { EditForm, EditLink } from "~/components/program-edit";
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
import { editChanges, fieldValue, FormError } from "../program-edit.server.ts";
import type { loader as rootLoader } from "../root.tsx";
import { applicationsOf, subscribedTo } from "../table-cache.ts";
import { useNow } from "../time.ts";
import {
  FIELD_GROUPS,
  fieldLabel,
  formatValue,
  groupLabel,
  groupOf,
  partLabel,
} from "../../server/modules/programs/fields.ts";
import {
  beijingYear,
  formatApply,
  formatWindow,
  timeOf,
} from "../../server/modules/programs/time.ts";
import type { Route } from "./+types/program-detail.ts";

type ProgramApi = ReturnType<typeof createApi>["programs"][":id"];
type Version = InferResponseType<ProgramApi["versions"]["$get"], 200>["versions"][number];
type History = InferResponseType<ProgramApi["edits"]["$get"], 200>;
type ProgramField = Program["fields"][number];
type FieldRow = { group: string; value: ReactNode; parts: ProgramField[] };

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
    const group = formText(form, "group");
    let changes;
    try {
      changes = editChanges(group, form);
    } catch (error) {
      if (error instanceof FormError) return data({ intent, group, error: error.message }, 400);
      throw error;
    }
    const json = { changes, reason: formText(form, "reason"), basis: formText(form, "basis") };
    const res = await api.programs[":id"].$patch({ param, json });
    if (res.status !== 200) {
      return data({ intent, group, error: (await res.json()).error.message }, res.status);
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
          ? { kind: "edit" as const, field, value: fieldValue(field, form), reason, basis }
          : { kind: "problem" as const, field, reason, basis: basis || null };
    } catch (error) {
      if (error instanceof FormError) return data({ intent, group, error: error.message }, 400);
      throw error;
    }
    const res = await api.programs[":id"].feedback.$post({ param, json });
    if (res.status !== 201) {
      return data({ intent, group, error: (await res.json()).error.message }, res.status);
    }
    return redirect(`/programs/${params.id}#feedback`);
  }
  if (intent === "withdraw_feedback") {
    const res = await api.feedback[":id"].$delete({ param: { id: formText(form, "feedback_id") } });
    if (res.status === 204) return redirect(`/programs/${params.id}#feedback`);
    return data({ intent, group: null, error: (await res.json()).error.message }, res.status);
  }
  if (intent === "merge") {
    const into = Number(formText(form, "into"));
    const res = await api.programs[":id"].merge.$post({ param, json: { into } });
    if (res.status === 204) return redirect(`/programs/${into}`);
    return data({ intent, group: null, error: (await res.json()).error.message }, res.status);
  }
  if (intent === "delete") {
    const json = { reason: formText(form, "reason") };
    const res = await api.programs[":id"].$delete({ param, json });
    if (res.status === 204) return redirect("/");
    return data({ intent, group: null, error: (await res.json()).error.message }, res.status);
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
  return data({ intent, group: null, error: (await res.json()).error.message }, res.status);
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
  // Fields the notices didn't state show only to editors, to fill in.
  const rows = rowsOf(program.fields, thisYear).filter(
    ({ parts }) => parts.length > 0 || can?.edit,
  );
  const applyValue = applyOf(program.fields);
  const applyUrl = valueOf(program.fields, "apply_url");
  const eventTime = formatWindow(windowIn(program.fields, "event"), thisYear);
  const cancelRemoval = (
    <Link
      to="."
      replace
      preventScrollReset
      className={buttonVariants({ variant: "outline", size: "sm" })}
    >
      取消
    </Link>
  );
  const formError = (group: string) =>
    actionData?.intent === "edit" && actionData.group === group ? actionData.error : undefined;
  const feedbackError = (group: string) =>
    actionData?.intent === "feedback" && actionData.group === group ? actionData.error : undefined;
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
                href={formatValue("apply_url", applyUrl, thisYear)}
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
                    <>
                      <Link to="?remove=merge" replace preventScrollReset className={menuItem}>
                        合并到其他项目
                      </Link>
                      <Link
                        to="?remove=delete"
                        replace
                        preventScrollReset
                        className={cn(menuItem, "text-destructive")}
                      >
                        删除项目
                      </Link>
                    </>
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
          多人反馈此处可能有误，请以原文为准
        </p>
      )}
      {can?.admin && search.get("remove") === "merge" && (
        <div className="card p-4 sm:p-5">
          <MergeForm
            programId={program.id}
            cancel={cancelRemoval}
            error={actionData?.intent === "merge" ? actionData.error : undefined}
          />
        </div>
      )}
      {can?.admin && search.get("remove") === "delete" && (
        <div className="card p-4 sm:p-5">
          <DeleteForm
            programId={program.id}
            cancel={cancelRemoval}
            error={actionData?.intent === "delete" ? actionData.error : undefined}
          />
        </div>
      )}
      {editing === "program" && (
        <EditForm group="program" program={program} error={formError("program")} />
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
            value: eventTime || <Missing />,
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
                    key={row.group}
                    className="relative px-4 py-3.5 sm:grid sm:grid-cols-[6.5rem_minmax(0,1fr)] sm:gap-4 sm:px-5"
                  >
                    <dt className="text-[13px] text-muted-foreground sm:pt-px">
                      {groupLabel(row.group)}
                    </dt>
                    <dd className="mt-1 min-w-0 text-sm sm:mt-0">
                      {editing === row.group ? (
                        <EditForm
                          group={row.group}
                          program={program}
                          error={formError(row.group)}
                        />
                      ) : giving === row.group ? (
                        <FeedbackForm
                          group={row.group}
                          program={program}
                          canEdit={Boolean(can?.edit)}
                          error={feedbackError(row.group)}
                        />
                      ) : (
                        <FieldValue
                          row={row}
                          versions={versions}
                          actions={
                            <>
                              {mayGive && row.parts.length > 0 && (
                                <FeedbackLink group={row.group} />
                              )}
                              {can?.edit && <EditLink group={row.group} />}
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
              help="他人已反馈的问题无需重复提交"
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
                    <SnapshotLink id={version.snapshot.id}>
                      查看快照
                      {version.attachments.length > 0 && `及 ${version.attachments.length} 个附件`}
                    </SnapshotLink>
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
        <div className="min-w-0 leading-relaxed">
          {row.parts.length > 0 ? row.value : <Missing />}
        </div>
        {/* Phones put them on the line of the field's name, leaving its value the width. */}
        <div className="flex shrink-0 gap-0.5 max-sm:absolute max-sm:top-2 max-sm:right-2.5">
          {row.parts.length > 0 && (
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
  const groups: { key: string; labels: string[]; part: ProgramField }[] = [];
  for (const part of parts) {
    const label = partLabel(part.field);
    const key = JSON.stringify([part.evidence, part.version?.number]);
    const group = groups.find((item) => item.key === key);
    if (group) group.labels.push(label);
    else groups.push({ key, labels: [label], part });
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
                  <SnapshotLink id={from.snapshot_id}>{from.notice.title}</SnapshotLink>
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

// Both ends of the application or the event.
function windowIn(fields: ProgramField[], group: "apply" | "event") {
  const time = (key: string) => timeOf(fields.find(({ field }) => field === key)?.value);
  return { start: time(`${group}:start`), end: time(`${group}:end`) };
}

function applyOf(fields: ProgramField[]) {
  const rolling = fields.some(({ field }) => field === "apply:rolling") || undefined;
  return { ...windowIn(fields, "apply"), rolling };
}

function rowsOf(fields: ProgramField[], thisYear: number): FieldRow[] {
  return FIELD_GROUPS.map((group) => {
    const parts = fields.filter(({ field }) => groupOf(field) === group);
    return { group, parts, value: groupValue(group, parts, thisYear) };
  });
}

function groupValue(group: string, parts: ProgramField[], thisYear: number) {
  const show = ({ field, value }: ProgramField) => formatValue(field, value, thisYear);
  if (parts.length === 0) return null;
  const [part] = parts;
  if (group === "apply") return formatApply(applyOf(parts), thisYear);
  if (group === "event") {
    const others = parts.filter(({ value }) => timeOf(value) === undefined).map(show);
    return [formatWindow(windowIn(parts, "event"), thisYear), ...others].filter(Boolean).join("，");
  }
  if (group === "dates") {
    return (
      <ul className="space-y-0.5">
        {parts.map((date) => (
          <li key={date.field}>
            {date.label}：{show(date)}
          </li>
        ))}
      </ul>
    );
  }
  if (group === "apply_url") {
    return (
      <a href={show(part)} target="_blank" rel="nofollow noopener" className="link break-all">
        {show(part).replace(/^mailto:/, "")}
      </a>
    );
  }
  return Array.isArray(part.value) && group !== "degrees" ? (
    <List items={part.value} />
  ) : (
    show(part)
  );
}

// Snapshots are for members (design §6.2). Guests get no link to one, which crawlers would follow.
function SnapshotLink({ id, children }: { id: number; children: ReactNode }) {
  const me = useRouteLoaderData<typeof rootLoader>("root")?.me;
  const to = `/snapshots/${id}`;
  return me && !me.frozen ? (
    <Link to={to} className="link">
      {children}
    </Link>
  ) : (
    <MembersOnly next={to} className="link text-left">
      {children}
    </MembersOnly>
  );
}
