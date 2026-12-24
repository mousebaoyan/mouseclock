import { z } from "@hono/zod-openapi";
import { Int, named, PageQuery, param, UnixSeconds, Url } from "../../platform/http.ts";
import {
  AttachmentFailureKind,
  Cohort,
  Evidence,
  ExtractedFields,
  IsoDate,
  Kind,
  ProgramName,
  Role,
} from "../programs/schemas.ts";

// Why a fetch failed, as the crawler reports it (api.md §6): a source's list, a notice or a probe.
export const FAILURES = [
  "timeout",
  "unreachable",
  "too_many_redirects",
  "http_status",
  "no_items",
  "restricted",
  "error",
] as const;
export type Failure = (typeof FAILURES)[number];
export const Failure = z.enum(FAILURES).openapi("Failure", {
  description:
    "前三种和 Fetcher 的一样；http_status：状态码不对；no_items：列表里没找到条目；restricted：源站要登录、只许校内访问或要验证码，detail 写它怎么说的；error：其他错误",
});

// A notice as a list page shows it, from a source's round or a probe.
export const ListedItem = z
  .strictObject({
    url: Url,
    title: z.string().trim().min(1).max(500),
    published_on: IsoDate.optional(),
  })
  .openapi("ListedItem");
export type ListedItem = z.infer<typeof ListedItem>;
// How a source is crawled where the usual way won't do; the crawler checks what is in it.
export const Config = z.record(z.string(), z.unknown(), { error: "抓取配置应为 JSON 对象" });

// The sources as admins manage them (design §7.2).
export const SourceQuery = PageQuery.extend({
  college_id: param(Int.positive()).optional(),
  availability: z.enum(["available", "unavailable"]).optional(),
});
export const SourceInput = z.strictObject({
  college_id: Int.positive(),
  url: z.url({ protocol: /^https?$/, ...named("网址") }).max(2000),
  section: z.string(named("栏目名称")).trim().max(200),
  browser: z.boolean(),
  keep_all: z.boolean(),
  config: Config.nullable(),
  unavailable_reason: z.string(named("暂时无法抓取的原因")).trim().min(1).max(1000).nullable(),
});
export const SourcePatch = SourceInput.partial().refine(
  (values) => Object.keys(values).length > 0,
  "请填写要修改的字段",
);
// A list page to try before it is saved as a source (design §7.2).
export const ProbeInput = SourceInput.pick({ url: true, browser: true, config: true });
export const Source = z.object({
  id: Int,
  college_id: Int,
  school_name: z.string(),
  college_name: z.string(),
  url: z.string(),
  section: z.string(),
  browser: z.boolean(),
  keep_all: z.boolean(),
  unavailable_reason: z.string().nullable(),
  crawled_at: UnixSeconds.nullable(),
});
export const SourceDetail = Source.extend({ config: Config.nullable() });

// How a source's round went (design §7.5).
export const RunSummary = z
  .object({
    id: Int,
    source_id: Int,
    started_at: UnixSeconds,
    finished_at: UnixSeconds,
    failure: z.union([Failure, z.null()]).openapi({ description: "为空是读到了列表" }),
    detail: z.string(),
    listed: Int,
    notice_failure_count: Int,
    attachment_failure_count: Int.openapi({ description: "抓到的通知里没读成的附件数" }),
  })
  .openapi("RunSummary");

export const SourceProbe = z
  .object({
    id: Int,
    url: z.string(),
    browser: z.boolean(),
    config: Config.nullable(),
    created_at: UnixSeconds,
    finished_at: UnixSeconds.nullable().openapi({ description: "为空是还在等抓取节点" }),
    items: z.array(ListedItem).openapi({ description: "抓到的条目" }),
    suggested_config: Config.nullable().openapi({ description: "生成的配置；为空是通用抓取就行" }),
    failure: z.union([Failure, z.null()]),
    detail: z.string(),
  })
  .openapi("SourceProbe");

export const MB = 1024 * 1024;

export const UnresolvedDate = z
  .strictObject({
    field: z.enum(["apply.start", "apply.end", "event.start", "event.end", "dates"]),
    text: z.string().trim().min(1).max(2000),
    evidence: z.array(Evidence).min(1).max(20),
  })
  .openapi("UnresolvedDate");
export type UnresolvedDate = z.infer<typeof UnresolvedDate>;

export const Detail = z.string().max(1000).openapi({ description: "具体原因，比如 HTTP 403" });
export const NoticeFailure = z
  .strictObject({ url: Url, failure: Failure, detail: Detail.optional() })
  .openapi("NoticeFailure");
export type NoticeFailure = z.infer<typeof NoticeFailure>;
export const Usage = z
  .strictObject({
    model: z.string().min(1).max(100),
    input_tokens: Int.min(0),
    output_tokens: Int.min(0),
  })
  .openapi("Usage");
export type Usage = z.infer<typeof Usage>;

// One program a notice is about, as design §8.2 lays out.
export const ExtractedProgram = z
  .strictObject({
    program_id: Int.optional().openapi({ description: "对照里的哪个项目；新项目不写" }),
    college_id: Int,
    cohort: Cohort,
    kind: Kind,
    name: ProgramName,
    role: Role.openapi({ description: "call：报名；update：补充；result：名单" }),
    fields: ExtractedFields,
    unresolved_dates: z.array(UnresolvedDate).max(30).optional(),
    checked: z
      .array(z.enum(["no_deadline", "new"]))
      .max(2)
      .optional()
      .openapi({
        description:
          "另一个模型也这样判断（总体设计 §8.3）：no_deadline 是报名通知确实没写截止，new 是学校没有这个项目，同学院、同届、同类型的那几个都不是",
      }),
  })
  .openapi("ExtractedProgram");
export type ExtractedProgram = z.infer<typeof ExtractedProgram>;

const attachment = {
  name: z.string().min(1).max(500),
  url: Url,
  content_type: z.string().min(1).max(200),
};
export const AttachmentInfo = z
  .union([
    z
      .strictObject({
        ...attachment,
        text: z.string().max(2 * MB),
        read_from_pictures: z.boolean().openapi({
          description: "文字里有 LLM 从图片或扫描页读出来的部分",
        }),
      })
      .openapi("ReadAttachment"),
    z
      .strictObject({ ...attachment, failure: AttachmentFailureKind, detail: Detail.optional() })
      .openapi("UnreadAttachment"),
  ])
  .openapi("AttachmentInfo");
export type AttachmentInfo = z.infer<typeof AttachmentInfo>;

// An attachment a round couldn't read, on the notice it is in.
export const AttachmentFailure = z
  .strictObject({
    notice_url: Url,
    url: Url,
    failure: AttachmentFailureKind,
    detail: Detail.optional(),
  })
  .openapi("AttachmentFailure");
export type AttachmentFailure = z.infer<typeof AttachmentFailure>;

// The crawl dashboard's filters (design §7.5).
export const CrawlStatus = z.enum(["failing", "stale", "failed", "new"]).openapi({
  description:
    "只看：failing 标红的，stale 标黄的，failed 这一天有一轮没读到列表、或有通知和附件没抓成、没抽取成的，new 这一天有新通知的",
});
export type CrawlStatus = z.infer<typeof CrawlStatus>;
export const CrawlSort = z.enum(["new", "usage"]).openapi({
  description: "new 这一天新通知多的在前，usage 这一天模型用量多的在前；不填是标红、标黄的在前",
});
export type CrawlSort = z.infer<typeof CrawlSort>;
