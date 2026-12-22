import type { InferResponseType } from "hono/client";
import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { cn } from "cn";
import type { createApi } from "../api.server.ts";
import { fieldLabel, formatValue } from "../../server/modules/programs/fields.ts";
import type { action } from "../routes/review.tsx";
import { formatApply } from "../../server/modules/programs/time.ts";
import { attachmentFailureText } from "./crawl.tsx";
import { FormMessage } from "./form.tsx";
import { ExternalLink } from "./icons.tsx";
import { Deciding, useDecision, type Decide } from "./review-decision.tsx";
import { KindTag, PROGRAM_KINDS } from "./tags.tsx";
import { Button, buttonVariants } from "./ui/button.tsx";
import { Select } from "./ui/select.tsx";

// An extraction's item on the review page (design §12.2): the field or program to check, against
// the notice, and the decision on it.

type Items = InferResponseType<ReturnType<typeof createApi>["review-items"]["$get"], 200>;
type Item = Items["items"][number];
type Reason = Items["reason"];
type Extracted = NonNullable<Item["extracted"]>;

// One item: which program and notice it is about, what to decide and the buttons that decide it.
export function ExtractionCard({
  item,
  reason,
  thisYear,
}: {
  item: Item;
  reason: Reason;
  thisYear: number;
}) {
  const { result, decision, decide, undo } = useDecision<typeof action>();
  const pending = decision !== null;
  return (
    <article aria-busy={pending} className="card">
      <header className="space-y-0.5 border-b px-4 py-3 sm:px-5">
        {item.program && (
          <Link
            to={`/programs/${item.program.id}`}
            className="link font-medium break-keep wrap-anywhere"
          >
            {item.program.school} {item.program.college} {item.program.name}
          </Link>
        )}
        <p className="text-[13px] text-muted-foreground">
          来自通知{" "}
          <Link to={`/snapshots/${item.notice.snapshot_id}`} className="link">
            {item.notice.title}
          </Link>
          <a
            href={item.notice.url}
            target="_blank"
            rel="nofollow noopener"
            className="link ml-2 inline-flex items-center gap-0.5"
          >
            原文
            <ExternalLink className="size-3" />
          </a>
        </p>
        {item.notice.unread_attachments.length > 0 && (
          <p className="text-[13px] text-warning">
            以下附件未能读取，请核对原文中的附件：
            {item.notice.unread_attachments
              .map((a) => `${a.name} ${attachmentFailureText(a.failure, a.detail)}`)
              .join("；")}
          </p>
        )}
      </header>
      {decision && <Deciding decision={decision} undo={undo} />}
      {/* Hidden rather than gone, so taking a decision back keeps what was picked. */}
      <div hidden={pending} className="space-y-4 px-4 py-4 sm:px-5">
        {item.field ? (
          <FieldCheck
            item={item}
            field={item.field}
            conflict={reason === "conflicts_edit"}
            decide={decide}
            thisYear={thisYear}
          />
        ) : reason === "no_deadline" ? (
          <NoDeadline item={item} decide={decide} />
        ) : (
          item.extracted && (
            <ProgramCheck
              item={item}
              extracted={item.extracted}
              reason={reason}
              decide={decide}
              thisYear={thisYear}
            />
          )
        )}
        <FormMessage error={result?.error} />
      </div>
    </article>
  );
}

function FieldCheck({
  item,
  field,
  conflict,
  decide,
  thisYear,
}: {
  item: Item;
  field: NonNullable<Item["field"]>;
  conflict: boolean;
  decide: Decide;
  thisYear: number;
}) {
  const { current } = field;
  const now = current && formatValue(field.key, current.value, thisYear);
  const source =
    current && (current.version === null ? "人工修改" : `第 ${current.version} 版通知`);
  return (
    <>
      <div>
        <p className="text-[13px] text-muted-foreground">{fieldLabel(field.key)}</p>
        {conflict && now !== null ? (
          <dl className="mt-1.5 grid divide-y overflow-hidden rounded-xl bg-muted/70 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
            <div className="px-3.5 py-2.5">
              <dt className="text-xs text-muted-foreground">现在（{source}）</dt>
              <dd className="mt-1">{now}</dd>
            </div>
            <div className="px-3.5 py-2.5">
              <dt className="text-xs text-muted-foreground">新通知（第 {field.version} 版）</dt>
              <dd className="mt-1 font-medium">
                <Value fieldKey={field.key} value={field.value} thisYear={thisYear} />
              </dd>
            </div>
          </dl>
        ) : (
          <>
            <div className="mt-0.5 text-[15px] font-medium">
              <Value fieldKey={field.key} value={field.value} thisYear={thisYear} />
            </div>
            {now !== null && now !== formatValue(field.key, field.value, thisYear) && (
              <p className="mt-1 text-[13px] text-muted-foreground">
                总表现在：{now}（{source}）
              </p>
            )}
          </>
        )}
      </div>
      <Evidence evidence={field.evidence} snapshotId={item.notice.snapshot_id} />
      <form method="post" onSubmit={decide} className="flex flex-wrap gap-2">
        <input type="hidden" name="id" value={item.id} />
        <Button name="intent" value="accept">
          {conflict ? "改用新通知的值" : "正确，写入总表"}
        </Button>
        <Button variant="outline" name="intent" value="reject">
          {conflict ? "保留现在的值" : "有误，不写入"}
        </Button>
        {/* A wrong time turned down leaves the program without it: the notice may give the right one. */}
        {!conflict && field.key.startsWith("apply:") && item.program && (
          <Link
            to={`/programs/${item.program.id}?edit=apply`}
            target="_blank"
            className={buttonVariants({ variant: "ghost" })}
          >
            有误，去项目页改
          </Link>
        )}
      </form>
    </>
  );
}

// A list of several things one to a line, anything else as the page shows the field.
function Value({
  fieldKey,
  value,
  thisYear,
}: {
  fieldKey: string;
  value: NonNullable<Item["field"]>["value"];
  thisYear: number;
}) {
  if (Array.isArray(value) && value.length > 1) {
    return (
      <ul className="list-disc space-y-0.5 pl-5">
        {value.map((entry) => (
          <li key={entry}>{formatValue(fieldKey, [entry], thisYear)}</li>
        ))}
      </ul>
    );
  }
  return formatValue(fieldKey, value, thisYear);
}

// The sentences a value was taken from, each with where to check it: the snapshot opened at the
// sentence, or the attachment it is in. Both open beside the list, which keeps its place.
function Evidence({
  evidence,
  snapshotId,
}: {
  evidence: { quote: string; attachment?: number }[];
  snapshotId: number;
}) {
  return (
    <ul className="space-y-2">
      {evidence.map(({ quote, attachment }) => (
        <li key={quote} className="rounded-xl bg-muted/70 px-3.5 py-2.5">
          <blockquote className="text-[13px] leading-relaxed whitespace-pre-line text-pretty">
            {quote}
          </blockquote>
          <p className="mt-1.5 text-xs text-muted-foreground">
            {attachment === undefined ? (
              <>
                出自通知正文
                <a
                  href={quoteLink(snapshotId, quote)}
                  target="_blank"
                  rel="noopener"
                  className="link ml-2"
                >
                  在快照中查看
                </a>
              </>
            ) : (
              <>
                出自附件 {attachment + 1}
                <a
                  href={`/api/v1/snapshots/${snapshotId}/attachments/${attachment}`}
                  download
                  className="link ml-2"
                >
                  下载附件
                </a>
              </>
            )}
          </p>
        </li>
      ))}
    </ul>
  );
}

// The snapshot scrolled to the quote and marked, where the browser has text fragments; a long
// quote by its first and last words, as it may run across lines and cells.
function quoteLink(snapshotId: number, quote: string) {
  const words = quote.replace(/\s+/g, " ").trim();
  const ends = words.length <= 40 ? [words] : [words.slice(0, 16), words.slice(-16)];
  const text = ends.map((end) => encodeURIComponent(end.trim()).replaceAll("-", "%2D")).join(",");
  return `/snapshots/${snapshotId}#:~:text=${text}`;
}

// Filled in on the program's page, the deadline answers this by itself.
function NoDeadline({ item, decide }: { item: Item; decide: Decide }) {
  return (
    <>
      <p className="text-[15px] font-medium">这条报名通知确实没有写报名截止吗？</p>
      <form method="post" onSubmit={decide} className="flex flex-wrap gap-2">
        <input type="hidden" name="id" value={item.id} />
        <Button name="intent" value="accept">
          确实没写
        </Button>
        {item.program && (
          <Link
            to={`/programs/${item.program.id}?edit=apply`}
            target="_blank"
            className={buttonVariants({ variant: "outline" })}
          >
            写了，去补充
          </Link>
        )}
      </form>
    </>
  );
}

function ProgramCheck({
  item,
  extracted,
  reason,
  decide,
  thisYear,
}: {
  item: Item;
  extracted: Extracted;
  reason: Reason;
  decide: Decide;
  thisYear: number;
}) {
  const program = item.program;
  if (reason === "unparsed_date") {
    const unresolved = extracted.program.unresolved_dates ?? [];
    return (
      <>
        {unresolved.map((date, index) => (
          <div key={index} className="space-y-2">
            <div>
              <p className="text-[13px] text-muted-foreground">
                {date.field === "dates" ? "其他时间" : fieldLabel(date.field.replace(".", ":"))}
              </p>
              <p className="mt-0.5 text-[15px] font-medium">{date.text}</p>
            </div>
            <Evidence evidence={date.evidence} snapshotId={item.notice.snapshot_id} />
          </div>
        ))}
        <p className="text-[15px] font-medium">需要把时间补到项目里吗？</p>
        <form method="post" onSubmit={decide} className="flex flex-wrap gap-2">
          <input type="hidden" name="id" value={item.id} />
          <Button name="intent" value="reject">
            不需要补充
          </Button>
          {program && (
            <Link
              to={`/programs/${program.id}?edit=${unresolved.at(0)?.field.split(".")[0] ?? "dates"}`}
              target="_blank"
              className={buttonVariants({ variant: "outline" })}
            >
              需要，去补充
            </Link>
          )}
          <Button variant="ghost" name="intent" value="accept">
            已补充，关闭
          </Button>
        </form>
      </>
    );
  }
  if (reason === "possible_duplicate") {
    return <Duplicate item={item} extracted={extracted} decide={decide} thisYear={thisYear} />;
  }
  return <Placing item={item} extracted={extracted} decide={decide} thisYear={thisYear} />;
}

function Duplicate({
  item,
  extracted,
  decide,
  thisYear,
}: {
  item: Item;
  extracted: Extracted;
  decide: Decide;
  thisYear: number;
}) {
  const { program } = extracted;
  const similar = extracted.programs.filter(
    (p) =>
      p.id !== item.program?.id &&
      p.college_id === program.college_id &&
      p.cohort === program.cohort &&
      p.kind === program.kind,
  );
  const [chosen, setChosen] = useState(similar.length === 1 ? similar[0].id : null);
  return (
    <>
      <Summary title="新通知里的项目" extracted={extracted} thisYear={thisYear} />
      {similar.length > 0 && (
        <fieldset className="space-y-2">
          <legend className="mb-2 text-[15px] font-medium">它和哪个已有项目是同一次报名？</legend>
          {similar.map((p) => (
            <Choice
              key={p.id}
              name={`same-${item.id}`}
              checked={chosen === p.id}
              onChange={() => setChosen(p.id)}
              label={
                <>
                  <span className="font-medium">{p.name}</span>
                  <a
                    href={`/programs/${p.id}`}
                    target="_blank"
                    rel="noopener"
                    className="link ml-2 text-[13px]"
                  >
                    查看
                  </a>
                  <span className="block text-[13px] text-muted-foreground">
                    报名时间：{formatApply(p.apply, thisYear)}
                  </span>
                </>
              }
            />
          ))}
        </fieldset>
      )}
      <form method="post" onSubmit={decide} className="flex flex-wrap gap-2">
        <input type="hidden" name="id" value={item.id} />
        <input type="hidden" name="intent" value="accept" />
        {similar.length > 0 && (
          <Button name="program_id" value={chosen ?? ""} disabled={chosen === null}>
            是同一个，合并到所选
          </Button>
        )}
        <Button variant="outline">不是，保留为新项目</Button>
      </form>
    </>
  );
}

// A notice whose program, college or cohort doesn't fit the school: a person places it in one of
// the school's programs, or a new one.
function Placing({
  item,
  extracted,
  decide,
  thisYear,
}: {
  item: Item;
  extracted: Extracted;
  decide: Decide;
  thisYear: number;
}) {
  const { program, colleges, programs } = extracted;
  const [mode, setMode] = useState<"existing" | "new">(programs.length > 0 ? "existing" : "new");
  const collegeName = (id: number) => colleges.find((c) => c.id === id)?.name ?? "";
  return (
    <>
      <Summary title="通知里的项目" extracted={extracted} thisYear={thisYear} />
      <form method="post" onSubmit={decide} className="space-y-4">
        <input type="hidden" name="id" value={item.id} />
        <fieldset className="space-y-2">
          <legend className="mb-2 text-[15px] font-medium">这条通知应归入哪个项目？</legend>
          {programs.length > 0 && (
            <Choice
              name={`place-${item.id}`}
              checked={mode === "existing"}
              onChange={() => setMode("existing")}
              label={<span className="font-medium">归入已有项目</span>}
            >
              <Select
                name="program_id"
                aria-label="已有项目"
                options={programs.map((p) => ({
                  value: String(p.id),
                  label: `${collegeName(p.college_id)}　${p.cohort} 届　${PROGRAM_KINDS[p.kind].label}　${p.name}`,
                }))}
              />
            </Choice>
          )}
          <Choice
            name={`place-${item.id}`}
            checked={mode === "new"}
            onChange={() => setMode("new")}
            label={<span className="font-medium">新建项目</span>}
          >
            <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_6rem_8rem]">
              <Select
                name="college_id"
                aria-label="学院"
                defaultValue={String(
                  colleges.find((c) => c.id === program.college_id)?.id ?? colleges[0].id,
                )}
                options={colleges.map((c) => ({ value: String(c.id), label: c.name }))}
              />
              <input
                name="cohort"
                inputMode="numeric"
                pattern="\d{4}"
                aria-label="届"
                defaultValue={program.cohort}
                className="field"
              />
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
          </Choice>
        </fieldset>
        <div className="flex flex-wrap gap-2">
          <Button name="intent" value="accept">
            {mode === "existing" ? "归入所选项目" : "新建项目"}
          </Button>
          <Button variant="outline" name="intent" value="reject" formNoValidate>
            不收这条通知
          </Button>
        </div>
      </form>
    </>
  );
}

// What extraction made of the notice's program.
function Summary({
  title,
  extracted,
  thisYear,
}: {
  title: string;
  extracted: Extracted;
  thisYear: number;
}) {
  const { program, colleges } = extracted;
  const college = colleges.find((c) => c.id === program.college_id);
  return (
    <div>
      <p className="text-[13px] text-muted-foreground">{title}</p>
      <p className="mt-1 flex flex-wrap items-center gap-2">
        <KindTag kind={program.kind} />
        <span className="text-[15px] font-medium">{program.name}</span>
      </p>
      <p className="mt-1 text-[13px] text-muted-foreground">
        {program.cohort} 届　{college?.name ?? "学院不在该校的学院清单中"}　报名时间：
        {formatApply(program.fields.apply?.value ?? null, thisYear)}
      </p>
    </div>
  );
}

// One of a few answers to pick, with what the answer needs filled in under it once picked.
function Choice({
  name,
  checked,
  onChange,
  label,
  children,
}: {
  name: string;
  checked: boolean;
  onChange: () => void;
  label: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "rounded-xl border transition-colors",
        checked ? "border-transparent bg-primary-soft" : "hover:bg-accent/50",
      )}
    >
      <label className="flex cursor-pointer items-start gap-3 px-3.5 py-3">
        <input
          type="radio"
          name={name}
          checked={checked}
          onChange={onChange}
          className="mt-0.5 size-4 shrink-0 appearance-none rounded-full border border-input bg-card transition-[border] outline-none checked:border-[5px] checked:border-primary focus-visible:ring-3 focus-visible:ring-ring/25"
        />
        <span className="min-w-0 flex-1">{label}</span>
      </label>
      {checked && children && <div className="px-3.5 pb-3.5 sm:pl-10.5">{children}</div>}
    </div>
  );
}
