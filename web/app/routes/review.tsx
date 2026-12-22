import type { InferResponseType } from "hono/client";
import { data, Link } from "react-router";
import { cn } from "cn";
import { Empty, Page } from "~/components/page";
import { Pagination } from "~/components/pagination";
import { DisputeCard, FeedbackCard } from "~/components/feedback-review";
import { ExtractionCard } from "~/components/extraction-review";
import type { TagColor } from "~/components/tags";
import { formText } from "../admin.server.ts";
import { apiContext, type createApi } from "../api.server.ts";
import { readApi } from "../api.ts";
import { beijingYear } from "../../server/modules/programs/time.ts";
import { KINDS } from "../../server/modules/programs/kinds.ts";
import type { Route } from "./+types/review.ts";

type Api = ReturnType<typeof createApi>;
type Items = InferResponseType<Api["review-items"]["$get"], 200>;
type Reason = Items["reason"];
type FeedbackQueue = InferResponseType<Api["feedback"]["$get"], 200>;
type Disputes = InferResponseType<Api["disputes"]["$get"], 200>;

// What each kind of item asks of a reviewer (design §8.3, §8.4), in the order the API lists them.
const REASONS: Record<Reason, { label: string; color: TagColor; guide: string }> = {
  unparsed_date: {
    label: "未识别的时间",
    color: "amber",
    guide: "原文写了时间，但程序未能识别是哪一天。需要的话到项目页补上，补完或无需补充时关闭此条。",
  },
  no_deadline: {
    label: "未写截止",
    color: "red",
    guide:
      "报名通知中未找到报名截止时间。打开通知核对：确实没写的选「确实没写」，写了的到项目页补上，补上后此条自动关闭。",
  },
  conflicts_edit: {
    label: "与人工修改不同",
    color: "orange",
    guide:
      "这些字段有人修改过，新通知又给出了不同的值。总表暂时保留人工修改的值，请决定是否改用新通知的值。",
  },
  implausible: {
    label: "时间异常",
    color: "amber",
    guide:
      "报名截止早于通知发布日期，或一段时间的开始晚于结束，可能有误。对照原文，值正确再写入总表；另一端有误的，到项目页改正，改正后自动写入。",
  },
  evidence_not_found: {
    label: "原句未找到",
    color: "violet",
    guide: "模型引用的原句在通知中找不到，值可能有误。对照原文，值正确再写入总表。",
  },
  evidence_in_picture: {
    label: "图片中的文字",
    color: "gray",
    guide:
      "这些值出自图片或扫描件，文字由模型识别，可能有错字。下载附件对照原图，值正确再写入总表。",
  },
  low_confidence: {
    label: "模型不确定",
    color: "sky",
    guide: "模型对这些值把握不足。对照原文，值正确再写入总表。",
  },
  unknown_program: {
    label: "项目对不上",
    color: "blue",
    guide: "模型认为通知属于已有项目，但该校没有对应的项目。请选择它应归入的项目，或新建项目。",
  },
  unknown_college: {
    label: "学院对不上",
    color: "teal",
    guide: "抽取出的学院不属于该校。请选择它应归入的项目，或选好学院后新建项目。",
  },
  implausible_cohort: {
    label: "届别异常",
    color: "pink",
    guide: "届别应在通知发布年份到其后两年之间。请选择它应归入的项目，或改正届别后新建项目。",
  },
  possible_duplicate: {
    label: "可能重复",
    color: "green",
    guide:
      "新建的项目与该校已有项目的学院、届别和类型都相同。同一次报名的请合并；需另外报名的（如第二批、专项计划）请保留。",
  },
};

// What people asked of the review page (design §12.2, §12.3), ahead of what extraction left.
const OTHERS = {
  disputes: {
    label: "争议",
    color: "red",
    guide:
      "这些项目有 3 人以上反馈有问题。看过反馈和修改记录后，到项目页改正，或者确认没错，写上说明再提交；待处理的反馈会一起关掉，说明就是处理结果。",
  },
  feedback: {
    label: "反馈",
    color: "orange",
    guide:
      "成员说项目哪里不对，或者申请改成什么。修改申请核对依据后通过就照申请改；只说有问题的，到项目页改好后点「已改正」，没问题的写明为什么。提了以后这一处又变过的会标出来。",
  },
} satisfies Record<string, { label: string; color: TagColor; guide: string }>;

const DOTS: Record<TagColor, string> = {
  red: "bg-tag-red",
  orange: "bg-tag-orange",
  amber: "bg-tag-amber",
  green: "bg-tag-green",
  teal: "bg-tag-teal",
  sky: "bg-tag-sky",
  blue: "bg-tag-blue",
  violet: "bg-tag-violet",
  pink: "bg-tag-pink",
  gray: "bg-tag-gray",
};

function isReason(value: string | null): value is Reason {
  return value !== null && Object.hasOwn(REASONS, value);
}

export function meta() {
  return [{ title: "审核 · 鼠钟" }];
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const api = context.get(apiContext);
  const params = new URL(request.url).searchParams;
  // Feedback pages apart from the items, so its pages stay its own however it came to be shown.
  const paging = (prefix: string) => ({
    page: params.get(`${prefix}page`) ?? undefined,
    per_page: params.get(`${prefix}per_page`) ?? undefined,
  });
  const asked = params.get("reason");
  const [items, feedback, disputes] = await Promise.all([
    api["review-items"]
      .$get({ query: { reason: isReason(asked) ? asked : undefined, ...paging("") } })
      .then(readApi<Items>),
    api.feedback.$get({ query: paging("feedback_") }).then(readApi<FeedbackQueue>),
    // Only admins review disputes (design §12.3).
    api.disputes
      .$get()
      .then(async (res) => (res.status === 403 ? null : (await readApi<Disputes>(res)).disputes)),
  ]);
  // Disputes first, then feedback, then what extraction left (design §12.2).
  const shown =
    asked === "disputes" && disputes
      ? "disputes"
      : asked === "feedback"
        ? "feedback"
        : isReason(asked)
          ? asked
          : disputes?.length
            ? "disputes"
            : feedback.total > 0
              ? "feedback"
              : items.reason;
  // Only the list shown goes to the page; of the others, how many they have.
  return {
    shown,
    counts: { disputes: disputes?.length ?? null, feedback: feedback.total, items: items.counts },
    disputes: shown === "disputes" ? disputes : null,
    feedback: shown === "feedback" ? feedback : null,
    items: shown === "disputes" || shown === "feedback" ? null : items,
    thisYear: beijingYear(new Date()),
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  const api = context.get(apiContext);
  const form = await request.formData();
  const intent = formText(form, "intent");
  const param = { id: formText(form, "id") };
  const number = (name: string) => {
    const value = formText(form, name);
    return value ? Number(value) : undefined;
  };
  // The program to merge into, or for a new one the college, cohort and kind the form also has.
  const decision =
    number("program_id") !== undefined || !form.has("college_id")
      ? { program_id: number("program_id") }
      : {
          college_id: number("college_id"),
          cohort: number("cohort"),
          kind: KINDS.find((kind) => kind === formText(form, "kind")),
        };
  const note = formText(form, "note");
  const result = (["corrected", "confirmed"] as const).find((r) => r === formText(form, "result"));
  const res =
    intent === "accept"
      ? await api["review-items"][":id"].accept.$post({ param, json: decision })
      : intent === "reject"
        ? await api["review-items"][":id"].reject.$post({ param })
        : intent === "feedback_accept"
          ? await api.feedback[":id"].accept.$post({ param })
          : intent === "feedback_reject"
            ? await api.feedback[":id"].reject.$post({ param, json: { note } })
            : intent === "resolve_dispute" && result
              ? await api.disputes[":id"].resolve.$post({ param, json: { result, note } })
              : null;
  if (res === null) throw data("不支持的操作", { status: 400 });
  if (res.status === 204) return null;
  return data({ error: (await res.json()).error.message }, res.status);
}

export default function Review({ loaderData }: Route.ComponentProps) {
  const { shown, counts, items, feedback, disputes, thisYear } = loaderData;
  const kinds = [
    ...(counts.disputes === null
      ? []
      : [{ key: "disputes", ...OTHERS.disputes, count: counts.disputes }]),
    { key: "feedback", ...OTHERS.feedback, count: counts.feedback },
    ...Object.entries(REASONS).map(([reason, kind]) => ({
      key: reason,
      ...kind,
      count: counts.items[reason] ?? 0,
    })),
  ];
  const waiting = kinds.filter((kind) => kind.count > 0);
  const current = kinds.find((kind) => kind.key === shown) ?? kinds[0];
  return (
    <Page title="审核" hideTitle>
      {waiting.length === 0 ? (
        <Empty>没有待审核的条目</Empty>
      ) : (
        <div className="grid items-start gap-5 lg:grid-cols-[13rem_minmax(0,1fr)]">
          <nav
            aria-label="待审核的类别"
            className="flex flex-wrap gap-2 lg:sticky lg:top-20 lg:flex-col lg:gap-0.5 lg:rounded-2xl lg:bg-card lg:p-1.5 lg:shadow-card"
          >
            {waiting.map((kind) => {
              const on = kind.key === current.key;
              return (
                <Link
                  key={kind.key}
                  to={`?reason=${kind.key}`}
                  aria-current={on ? "page" : undefined}
                  className={cn(
                    "chip gap-2 lg:h-9 lg:rounded-full lg:border-transparent",
                    on && "selected",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn("size-1.5 rounded-full", DOTS[kind.color])}
                  />
                  <span className="flex-1">{kind.label}</span>
                  <span className="text-xs tabular-nums">{kind.count}</span>
                </Link>
              );
            })}
          </nav>
          {current.count === 0 ? (
            <Empty>「{current.label}」已全部处理</Empty>
          ) : (
            <section aria-label={current.label} className="min-w-0 space-y-3">
              <p className="rounded-xl bg-primary-soft px-4 py-3 text-[13px] leading-relaxed text-pretty sm:px-5">
                {current.guide}
              </p>
              <ol className="space-y-3">
                {disputes?.map((dispute) => (
                  <li key={dispute.id}>
                    <DisputeCard dispute={dispute} thisYear={thisYear} />
                  </li>
                ))}
                {feedback?.items.map((item) => (
                  <li key={item.id}>
                    <FeedbackCard item={item} thisYear={thisYear} />
                  </li>
                ))}
                {items?.items.map((item) => (
                  <li key={item.id}>
                    <ExtractionCard item={item} reason={items.reason} thisYear={thisYear} />
                  </li>
                ))}
              </ol>
              {feedback && (
                <Pagination
                  total={feedback.total}
                  page={feedback.page}
                  perPage={feedback.per_page}
                  prefix="feedback_"
                />
              )}
              {items && (
                <Pagination total={items.total} page={items.page} perPage={items.per_page} />
              )}
            </section>
          )}
        </div>
      )}
    </Page>
  );
}
