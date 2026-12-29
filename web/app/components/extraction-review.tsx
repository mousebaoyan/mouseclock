import type { InferResponseType } from "hono/client";
import { useEffect, useEffectEvent, useId, useState, type ReactNode } from "react";
import { Link, useRouteLoaderData } from "react-router";
import { cn } from "cn";
import type { createApi } from "../api.server.ts";
import {
  fieldLabel,
  fieldOf,
  formatValue,
  groupOf,
  placesOf,
} from "../../server/modules/programs/fields.ts";
import { formatApply } from "../../server/modules/programs/time.ts";
import type { loader as rootLoader } from "../root.tsx";
import type { action } from "../routes/review.tsx";
import type { loader as snapshotLoader } from "../routes/snapshot.tsx";
import { usePart } from "../unreached.ts";
import { attachmentFailureText } from "./crawl.tsx";
import { DatesInputs, FieldInputs } from "./field-input.tsx";
import { FormMessage } from "./form.tsx";
import { ExternalLink } from "./icons.tsx";
import { DeleteForm, MergeForm, targetLabel } from "./program-remove.tsx";
import { Deciding, useDecision, type Decide } from "./review-decision.tsx";
import { KindTag, PROGRAM_KINDS } from "./tags.tsx";
import { Button } from "./ui/button.tsx";
import { Select } from "./ui/select.tsx";
import { useSlide } from "./ui/slide.ts";

// An extraction's item on the review page (design §12.2): the field or program to check, against
// the notice, and the decision on it.

type Items = InferResponseType<ReturnType<typeof createApi>["review-items"]["$get"], 200>;
type Item = Items["items"][number];
type Reason = Items["reason"];
type Extracted = NonNullable<Item["extracted"]>;
type Attachment = Item["notice"]["attachments"][number];

// What the card shows under its header: the question, the form to put it right instead of
// answering, or an admin's to be rid of the program.
type Mode = "ask" | "correct" | "merge" | "delete";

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
  const [mode, setMode] = useState<Mode>("ask");
  const admin = useRouteLoaderData<typeof rootLoader>("root")?.me?.can.admin;
  const pending = decision !== null;
  const { program, notice } = item;
  const back = (
    <Button type="button" size="sm" variant="outline" onClick={() => setMode("ask")}>
      取消
    </Button>
  );
  const asked = {
    item,
    decide,
    thisYear,
    correct: () => setMode("correct"),
    correction: mode === "correct" && <CorrectForm item={item} decide={decide} cancel={back} />,
  };
  const unread = notice.attachments.flatMap(({ name, failure, detail }) =>
    failure ? `${name} ${attachmentFailureText(failure, detail)}` : [],
  );
  return (
    <article aria-busy={pending} className="card">
      <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 border-b sm:flex-nowrap px-4 py-3 sm:px-5">
        <div className="min-w-0 space-y-0.5">
          {program && (
            <Link
              to={`/programs/${program.id}`}
              className="link font-medium break-keep wrap-anywhere"
            >
              {program.school} {program.college} {program.name}
            </Link>
          )}
          <p className="text-[13px] text-muted-foreground">
            来自通知{" "}
            <Link to={`/snapshots/${notice.snapshot_id}`} className="link">
              {notice.title}
            </Link>
            <a
              href={notice.url}
              target="_blank"
              rel="nofollow noopener"
              className="link ml-2 inline-flex items-center gap-0.5"
            >
              原文
              <ExternalLink className="size-3" />
            </a>
          </p>
          {unread.length > 0 && (
            <p className="text-[13px] text-warning">
              以下附件未能读取，请核对原文中的附件：{unread.join("；")}
            </p>
          )}
        </div>
        {admin && program && !pending && (
          <div className="-mx-2 flex shrink-0">
            {/* A likely duplicate's own question already merges it. */}
            {reason !== "possible_duplicate" && (
              <Button size="xs" variant="ghost" onClick={() => setMode("merge")}>
                合并到其他项目
              </Button>
            )}
            <Button size="xs" variant="ghost" onClick={() => setMode("delete")}>
              删除项目
            </Button>
          </div>
        )}
      </header>
      {decision && <Deciding decision={decision} undo={undo} />}
      {/* Hidden rather than gone, so taking a decision back keeps what was picked. */}
      <div hidden={pending} className="space-y-4 px-4 py-4 sm:px-5">
        {program && mode === "merge" ? (
          <MergeForm programId={program.id} onSubmit={decide} cancel={back} />
        ) : program && mode === "delete" ? (
          <DeleteForm programId={program.id} onSubmit={decide} cancel={back} />
        ) : item.field ? (
          <FieldCheck {...asked} field={item.field} conflict={reason === "conflicts_edit"} />
        ) : reason === "no_deadline" ? (
          <NoDeadline {...asked} />
        ) : reason === "unparsed_date" ? (
          <UnparsedDates {...asked} />
        ) : (
          item.extracted &&
          (reason === "possible_duplicate" ? (
            <Duplicate {...asked} extracted={item.extracted} />
          ) : (
            <Placing {...asked} extracted={item.extracted} />
          ))
        )}
        <FormMessage error={result?.error} />
        <Original notice={notice} initial={reason === "no_deadline"} />
      </div>
    </article>
  );
}

type Asked = {
  item: Item;
  decide: Decide;
  thisYear: number;
  // Opens the form to put it right, which then stands in for the buttons.
  correct: () => void;
  correction: ReactNode;
};

function FieldCheck({
  item,
  field,
  conflict,
  decide,
  thisYear,
  correct,
  correction,
}: Asked & { field: NonNullable<Item["field"]>; conflict: boolean }) {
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
              <dt className="text-xs text-muted-foreground">当前（{source}）</dt>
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
                总表当前：{now}（{source}）
              </p>
            )}
          </>
        )}
      </div>
      <Evidence evidence={field.evidence} notice={item.notice} />
      {correction || (
        <form method="post" onSubmit={decide} className="flex flex-wrap gap-2">
          <input type="hidden" name="id" value={item.id} />
          <Button name="intent" value="accept">
            {conflict ? "改用新通知的值" : "正确，写入总表"}
          </Button>
          <Button variant="outline" name="intent" value="reject">
            {conflict ? "保留当前的值" : "有误，不写入"}
          </Button>
          <Button type="button" variant="outline" onClick={correct}>
            {conflict ? "均有误，改正" : "有误，改正"}
          </Button>
        </form>
      )}
    </>
  );
}

// Puts right what the extraction got wrong or missed, starting from what it said of the field and
// what the program's times are now. A time comes with the other end, which may be the wrong one.
function CorrectForm({ item, decide, cancel }: { item: Item; decide: Decide; cancel: ReactNode }) {
  const { field, extracted, program } = item;
  const unresolved = extracted?.program.unresolved_dates ?? [];
  const keys = field
    ? [field.key]
    : extracted
      ? unresolved.map((date) => date.field.replace(".", ":"))
      : ["apply:end"];
  const places = [...new Set(keys.filter((key) => key !== "dates").flatMap((key) => besides(key)))];
  const now = program?.times ?? [];
  return (
    <form method="post" onSubmit={decide} className="space-y-4 border-t pt-4">
      <input type="hidden" name="id" value={item.id} />
      {places.map((place) => (
        <input key={place} type="hidden" name="place" value={place} />
      ))}
      {places.length > 0 && (
        <FieldInputs
          fields={places}
          now={now}
          said={field ? { field: field.key, value: field.value } : undefined}
        />
      )}
      {keys.includes("dates") && <DatesInputs now={now} />}
      <div className="flex gap-2">
        <Button size="sm" name="intent" value="correct">
          改正，写入总表
        </Button>
        {cancel}
      </div>
    </form>
  );
}

// The places asked about with one: a time's window whole, anything else alone.
function besides(key: string) {
  return isTime(key) ? placesOf(groupOf(key)).filter(isTime) : [key];
}

function isTime(place: string) {
  return ["time", "flag"].includes(fieldOf(place)?.type ?? "");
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
// sentence, or the attachment it is in, a picture shown right here. Both open beside the list, which
// keeps its place.
function Evidence({
  evidence,
  notice,
}: {
  evidence: { quote: string; attachment?: number }[];
  notice: Item["notice"];
}) {
  const quotes = evidence.map(({ quote, attachment }, index) => ({
    quote,
    file: notice.attachments.find(({ position }) => position === attachment),
    // A picture is shown once, however many of its sentences are quoted.
    first: evidence.findIndex((other) => other.attachment === attachment) === index,
  }));
  return (
    <ul className="space-y-2">
      {quotes.map(({ quote, file, first }) => (
        <li key={quote} className="rounded-xl bg-muted/70 px-3.5 py-2.5">
          <blockquote className="text-[13px] leading-relaxed whitespace-pre-line text-pretty">
            {quote}
          </blockquote>
          <p className="mt-1.5 text-xs text-muted-foreground">
            {file ? (
              <>
                出自附件 <AttachmentLink notice={notice} file={file} />
              </>
            ) : (
              <>
                出自通知正文
                <a
                  href={quoteLink(notice.snapshot_id, quote)}
                  target="_blank"
                  rel="noopener"
                  className="link ml-2"
                >
                  在快照中查看
                </a>
              </>
            )}
          </p>
          {file?.picture && first && (
            <div className="mt-2 max-h-[28rem] overflow-y-auto rounded-lg border">
              <Picture notice={notice} file={file} />
            </div>
          )}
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

// The notice as it was fetched, opened in place: its words and tables, and its attachments, with
// the pictures shown.
function Original({ notice, initial }: { notice: Item["notice"]; initial: boolean }) {
  const { open, opened, toggle, box } = useSlide<HTMLDivElement>(initial);
  const id = useId();
  const { load, data, failed } = usePart<typeof snapshotLoader>();
  const path = `/snapshots/${notice.snapshot_id}`;
  const onOpened = useEffectEvent(load);
  useEffect(() => {
    if (opened) onOpened(path);
  }, [opened, path]);
  return (
    <div>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        aria-expanded={open}
        aria-controls={id}
        onClick={toggle}
        className="-ml-2"
      >
        {open ? "收起通知" : "展开通知"}
      </Button>
      <div ref={box} id={id} hidden={!open} className="flow-root">
        {opened && (
          <div className="mt-2 max-h-[32rem] space-y-3 overflow-y-auto rounded-xl border px-4 py-3">
            {data ? (
              <div
                className="snapshot text-[13px]"
                // Sanitized on the server against an allowlist (programs/sanitize.ts).
                dangerouslySetInnerHTML={{ __html: data.snapshot.html }}
              />
            ) : failed ? (
              <button type="button" onClick={() => load(path)} className="link text-[13px]">
                无法加载，点击重试
              </button>
            ) : (
              <p className="text-[13px] text-muted-foreground">正在加载…</p>
            )}
            {notice.attachments.map((file) => (
              <div key={file.position} className="space-y-1.5 text-[13px]">
                附件：
                <AttachmentLink notice={notice} file={file} />
                {file.picture && <Picture notice={notice} file={file} />}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function attachmentUrl(notice: Item["notice"], file: Attachment) {
  return `/api/v1/snapshots/${notice.snapshot_id}/attachments/${file.position}`;
}

function Picture({ notice, file }: { notice: Item["notice"]; file: Attachment }) {
  return (
    <img
      src={attachmentUrl(notice, file)}
      alt={file.name}
      loading="lazy"
      className="rounded-lg bg-white"
    />
  );
}

function AttachmentLink({ notice, file }: { notice: Item["notice"]; file: Attachment }) {
  if (file.size === null) return <span className="break-all">{file.name}</span>;
  return (
    <a href={attachmentUrl(notice, file)} download className="link break-all">
      {file.name}
    </a>
  );
}

function NoDeadline({ item, decide, correct, correction }: Asked) {
  return (
    <>
      <p className="text-[15px] font-medium">这条报名通知是否确实未注明报名截止时间？</p>
      {correction || (
        <form method="post" onSubmit={decide} className="flex flex-wrap gap-2">
          <input type="hidden" name="id" value={item.id} />
          <Button name="intent" value="accept">
            确实未注明
          </Button>
          <Button type="button" variant="outline" onClick={correct}>
            已注明，补充填写
          </Button>
        </form>
      )}
    </>
  );
}

function UnparsedDates({ item, decide, correct, correction }: Asked) {
  return (
    <>
      {(item.extracted?.program.unresolved_dates ?? []).map((date, index) => (
        <div key={index} className="space-y-2">
          <div>
            <p className="text-[13px] text-muted-foreground">
              {fieldLabel(date.field.replace(".", ":"))}
            </p>
            <p className="mt-0.5 text-[15px] font-medium">{date.text}</p>
          </div>
          <Evidence evidence={date.evidence} notice={item.notice} />
        </div>
      ))}
      <p className="text-[15px] font-medium">是否需要将时间补充到项目中？</p>
      {correction || (
        <form method="post" onSubmit={decide} className="flex flex-wrap gap-2">
          <input type="hidden" name="id" value={item.id} />
          <Button type="button" onClick={correct}>
            需要补充
          </Button>
          <Button variant="outline" name="intent" value="reject">
            不需要补充
          </Button>
        </form>
      )}
    </>
  );
}

function Duplicate({ item, extracted, decide, thisYear }: Asked & { extracted: Extracted }) {
  const { program, colleges } = extracted;
  const others = extracted.programs.filter((p) => p.id !== item.program?.id);
  const [similar, rest] = [true, false].map((alike) =>
    others.filter(
      (p) =>
        alike ===
        (p.college_id === program.college_id &&
          p.cohort === program.cohort &&
          p.kind === program.kind),
    ),
  );
  const [chosen, setChosen] = useState(similar.length === 1 ? String(similar[0].id) : "");
  const [another, setAnother] = useState(false);
  function choose(id: string, elsewhere: boolean) {
    setChosen(id);
    setAnother(elsewhere);
  }
  return (
    <>
      <Summary title="新通知中的项目" extracted={extracted} thisYear={thisYear} />
      {others.length > 0 && (
        <fieldset className="space-y-2">
          <legend className="mb-2 text-[15px] font-medium">
            请选择与该项目属于同一次报名的已有项目
          </legend>
          {similar.map((p) => (
            <Choice
              key={p.id}
              name={`same-${item.id}`}
              checked={chosen === String(p.id) && !another}
              onChange={() => choose(String(p.id), false)}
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
          {rest.length > 0 && (
            <Choice
              name={`same-${item.id}`}
              checked={another}
              onChange={() => choose("", true)}
              label={<span className="font-medium">该校的其他项目</span>}
            >
              <Select
                aria-label="该校的其他项目"
                onValueChange={(id) => choose(id, true)}
                options={[
                  { value: "", label: "请选择项目" },
                  ...rest.map((p) => ({
                    value: String(p.id),
                    label: targetLabel({ ...p, college: collegeName(colleges, p.college_id) }),
                  })),
                ]}
              />
            </Choice>
          )}
        </fieldset>
      )}
      <form method="post" onSubmit={decide} className="flex flex-wrap gap-2">
        <input type="hidden" name="id" value={item.id} />
        <input type="hidden" name="intent" value="accept" />
        {others.length > 0 && (
          <Button name="program_id" value={chosen} disabled={!chosen}>
            合并到所选项目
          </Button>
        )}
        <Button variant="outline">均不属于，保留为新项目</Button>
      </form>
    </>
  );
}

function collegeName(colleges: Extracted["colleges"], id: number) {
  return colleges.find((c) => c.id === id)?.name ?? "";
}

// A notice whose program, college or cohort doesn't fit the school: a person places it in one of
// the school's programs, or a new one.
function Placing({ item, extracted, decide, thisYear }: Asked & { extracted: Extracted }) {
  const { program, colleges, programs } = extracted;
  const [mode, setMode] = useState<"existing" | "new">(programs.length > 0 ? "existing" : "new");
  const known = colleges.some((c) => c.id === program.college_id);
  return (
    <>
      <Summary title="通知中的项目" extracted={extracted} thisYear={thisYear} />
      <form method="post" onSubmit={decide} className="space-y-4">
        <input type="hidden" name="id" value={item.id} />
        <fieldset className="space-y-2">
          <legend className="mb-2 text-[15px] font-medium">请选择这条通知应归入的项目</legend>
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
                required
                options={[
                  { value: "", label: "请选择项目" },
                  ...programs.map((p) => ({
                    value: String(p.id),
                    label: targetLabel({ ...p, college: collegeName(colleges, p.college_id) }),
                  })),
                ]}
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
                required
                defaultValue={known ? String(program.college_id) : ""}
                options={[
                  ...(known ? [] : [{ value: "", label: "请选择学院" }]),
                  ...colleges.map((c) => ({ value: String(c.id), label: c.name })),
                ]}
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
            不收录这条通知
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
