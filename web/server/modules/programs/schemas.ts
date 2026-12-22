import { z } from "@hono/zod-openapi";
import { BoolParam, Int, named, param, UnixSeconds } from "../../platform/http.ts";
import { KIND_LABELS, KINDS } from "./kinds.ts";
import { TAG_COLORS, TAG_THRESHOLD } from "./tag-rules.ts";

// The shapes of programs and their fields (design §8.2): what extraction submits, what the
// database stores on programs and their versions, and what pages show. Keys left out
// mean "not stated"; the crawler drops empty values instead of sending null.

export const Kind = z.enum(KINDS);

export const ClosesAt = UnixSeconds.openapi({
  description:
    "报名结束的时刻，状态按它算（总体设计 §9.1）：写了截止的是截止，没写的是活动结束，都没写的是这一届推免结束，即前一年的 10 月底",
});
export type Kind = z.infer<typeof Kind>;

export const ROLES = ["call", "update", "result"] as const;
export const Role = z.enum(ROLES);
export type Role = z.infer<typeof Role>;

export const IsoDate = z.iso.date().openapi({ description: "YYYY-MM-DD，北京时间的日期" });

const MonthValue = z
  .strictObject({
    month: z
      .string()
      .regex(/^\d{4}-(?:0[1-9]|1[0-2])$/)
      .openapi({ description: "YYYY-MM" }),
    part: z
      .enum(["early", "mid", "late"])
      .optional()
      .openapi({ description: "上旬（含月初）、中旬、下旬（含月底）" }),
  })
  .openapi("TimeToMonth");

// A time as far as the notice states it, no further (design §8.2): to the minute, the day, the
// third of a month or the month. A strict object each, so no mix of the three gets through.
export const TimeValue = z
  .union([
    z
      .strictObject({
        date: IsoDate,
        time: z
          .string()
          .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/)
          .openapi({ description: "HH:MM；「24 点」写 24:00" }),
      })
      .openapi("TimeToMinute"),
    z
      .strictObject({
        date: IsoDate,
        mark: z
          .enum(["before", "about"])
          .optional()
          .openapi({ description: "before：「X 日前」；about：「前后」「左右」" }),
      })
      .openapi("TimeToDay"),
    MonthValue,
  ])
  .openapi("TimeValue");
export type TimeValue = z.infer<typeof TimeValue>;

export const Text = z.string().trim().min(1).max(500);
export const Texts = z.array(Text).min(1).max(100);

function hasTime(window: { start?: TimeValue; end?: TimeValue }) {
  return window.start !== undefined || window.end !== undefined;
}

export const Evidence = z
  .strictObject({
    quote: z.string().min(1).max(2000),
    attachment: z
      .number()
      .int()
      .min(0)
      .max(99)
      .optional()
      .openapi({ description: "附件在快照里的序号，从 0 开始；在正文里的不写" }),
  })
  .openapi("Evidence");
export type Evidence = z.infer<typeof Evidence>;

export const ApplyValue = z
  .strictObject({
    start: TimeValue.optional(),
    end: TimeValue.optional(),
    rolling: z.literal(true).optional().openapi({ description: "额满即止、先到先审" }),
  })
  .refine((v) => hasTime(v) || v.rolling, "报名时间至少要有开始、截止或额满即止")
  .openapi("ApplyValue");
export type ApplyValue = z.infer<typeof ApplyValue>;

export const Mode = z.enum(["online", "offline", "hybrid"]);
const Degrees = z.array(z.enum(["master", "direct_phd"])).min(1);
export const DegreeList = Degrees.refine((v) => new Set(v).size === v.length, "招收类型有重复");
export const ApplyUrl = z.url({ protocol: /^(?:https?|mailto)$/ }).max(2000);

export const EventValue = z
  .strictObject({
    start: TimeValue.optional(),
    end: TimeValue.optional(),
    mode: Mode.optional(),
    place: Text.optional(),
  })
  .refine((v) => hasTime(v) || v.mode !== undefined || v.place !== undefined, "活动时间是空的")
  .openapi("EventValue");

export const DateItem = z
  .strictObject({
    label: z.string().trim().min(1).max(50),
    start: TimeValue.optional(),
    end: TimeValue.optional(),
  })
  .refine(hasTime, "其他时间的每一项都要有时间")
  .openapi("DateItem");

// A field as extraction gives it: the value, the sentences behind it, how sure the model is, and
// whether a second model bore it out.
function entry<S extends z.ZodType>(value: S) {
  return z
    .strictObject({
      value,
      evidence: z.array(Evidence).min(1).max(20),
      confidence: z.number().min(0).max(1),
      checked: z.literal(true).optional().openapi({
        description:
          "另一个模型核对过（总体设计 §8.3）：证据出自图片的，图片另读一遍后值还在；置信度低的，另一个模型独立抽出同样的值",
      }),
    })
    .optional();
}

// The fields of design §8.2, one key each; a new field is a new key here.
export const ExtractedFields = z
  .strictObject({
    apply: entry(ApplyValue),
    apply_url: entry(ApplyUrl),
    event: entry(EventValue),
    dates: entry(z.array(DateItem).min(1).max(30)),
    degrees: entry(DegreeList),
    majors: entry(Texts),
    requirements: entry(Texts),
    materials: entry(Texts),
    assessment: entry(Texts),
    quota: entry(Text),
    benefits: entry(Texts),
    contacts: entry(Texts),
  })
  .openapi("ExtractedFields");
export type ExtractedFields = z.infer<typeof ExtractedFields>;
export type FieldKey = keyof ExtractedFields;
export type FieldValue<K extends FieldKey> = NonNullable<ExtractedFields[K]>["value"];

export const ProgramName = z.string(named("项目名称")).trim().min(1).max(200);
const COHORTS = { min: 2000, max: 2100 };
export const Cohort = z
  .number(named("届"))
  .int()
  .min(COHORTS.min)
  .max(COHORTS.max)
  .openapi({ description: "届" });

// What a program has besides its fields, which people can change too.
export const ProgramColumns = z.object({
  name: ProgramName.optional(),
  cohort: Cohort.optional(),
  kind: Kind.optional(),
});

// The cohort as a query string gives it.
export const ProgramTableQuery = z.object({
  cohort: param(Int.min(COHORTS.min).max(COHORTS.max)).openapi({ description: "届" }),
});

// The table narrowed on the server, for those who can't take a whole cohort, such as Agents
// (api.md §3). The page filters in the browser and asks for none of these.
export const ProgramFilterQuery = ProgramTableQuery.extend({
  q: z.string().trim().max(200).default("").openapi({
    description: "关键词：学校名、简称、学院名或项目名里有它的，不分大小写",
  }),
  kind: Kind.optional().openapi({
    description: `类型：${Object.entries(KIND_LABELS)
      .map(([kind, label]) => `${kind} ${label}`)
      .join("，")}`,
  }),
  closed: BoolParam.optional().openapi({
    description: "true 只要已截止的，false 只要还没截止的，不带是都要",
  }),
});
export type ProgramFilters = z.infer<typeof ProgramFilterQuery>;

export const ExpectedQuery = ProgramTableQuery.extend({
  college: param(Int).optional().openapi({ description: "学院；不带是接下来最早的 10 个" }),
});

// 预计什么时候发通知 (design §9.5): a program of the cohort not out yet, a year on from the
// cohort before's.
export const ExpectedNotice = z
  .object({
    college: z.object({
      id: Int,
      name: z.string(),
      school: z.object({
        name: z.string(),
        logo: z.string().nullable().openapi({ description: "校徽的地址，没有为空" }),
      }),
    }),
    kind: Kind,
    published: MonthValue.openapi({ description: "预计发通知的旬" }),
    deadline: MonthValue.nullable().openapi({ description: "预计报名截止的旬" }),
    previous: z
      .object({ id: Int, published_on: IsoDate, deadline: z.union([TimeValue, z.null()]) })
      .openapi({
        description: "照着推的上一届项目，它最早那份报名通知的发布日期和这个项目的报名截止",
      }),
  })
  .openapi("ExpectedNotice");

// A row of the table (design §10): only what the table shows, filters and sorts by. `apply` is
// what the page shows; the two instants are for status, countdowns and sorting.
export const TableProgram = z
  .object({
    id: Int,
    school: z.object({
      name: z.string(),
      short_names: z.array(z.string()).openapi({ description: "简称，只用来搜索" }),
      tier: z.string().nullable(),
      logo: z.string().nullable().openapi({ description: "校徽的地址，没有为空" }),
    }),
    college: z.object({
      id: Int,
      name: z.string(),
      region: z.string(),
      directions: z.array(z.string()),
      tags: z
        .array(z.string())
        .openapi({ description: `算数的学院标签：${TAG_THRESHOLD} 人以上贴的` }),
    }),
    kind: Kind,
    name: z.string(),
    apply: z.union([ApplyValue, z.null()]),
    apply_start: UnixSeconds.nullable(),
    apply_deadline: UnixSeconds.nullable(),
    closes_at: ClosesAt,
    subscribers: Int.openapi({ description: "订阅人数" }),
    disputed: z.boolean().openapi({ description: "有争议" }),
    notice: z
      .object({ url: z.string(), published_on: IsoDate.nullable() })
      .openapi({ description: "原文：最近一个报名版本的通知，没有就用最近一个版本的" }),
  })
  .openapi("TableProgram");
export const ProgramTable = z
  .object({
    programs: z.array(TableProgram),
  })
  .openapi("ProgramTable");

const Notice = z.object({
  title: z.string(),
  url: z.string(),
  published_on: IsoDate.nullable(),
  removed: z.boolean().openapi({ description: "原文已删除，快照照样能看" }),
});

const FieldVersion = z
  .object({ number: Int, snapshot_id: Int, notice: Notice.pick({ title: true, url: true }) })
  .openapi("FieldVersion");

// A field, or a part of one, as programs keep it: its own evidence, and the version it
// came from. Parts can come from different versions, as a deadline put back does.
function part<S extends z.ZodType>(value: S) {
  return z.object({
    value,
    evidence: z.array(Evidence),
    confidence: z.number().nullable(),
    version: z.union([FieldVersion, z.null()]).openapi({ description: "为空是人改的" }),
  });
}

// One of the other dates, which has a start, an end or both (§8.2). Strict, so a start written
// wrong fails rather than being dropped for the end-only form.
export const DateWindow = z.union([
  z.strictObject({ start: TimeValue, end: TimeValue.optional() }),
  z.strictObject({ end: TimeValue }),
]);
export type DateWindow = z.infer<typeof DateWindow>;

// The other dates as they are kept, each window under its label. A date's own type can't tell that
// it has a start or an end, which DateItem has checked.
export function windowsByLabel(dates: z.infer<typeof DateItem>[]) {
  return Object.fromEntries(dates.map(({ label, ...window }) => [label, DateWindow.parse(window)]));
}

// A value as programs keep it, a part of a field made of parts on its own; or a program's
// name, cohort or kind, as edits keep them.
export const StoredValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
  TimeValue,
  DateWindow,
]);
export type StoredValue = z.infer<typeof StoredValue>;

// The fields of design §8.2 put back together, each part with what supports it.
export const ProgramFields = z
  .object({
    apply: z
      .object({
        start: part(TimeValue).optional(),
        end: part(TimeValue).optional(),
        rolling: part(z.literal(true)).optional(),
      })
      .optional(),
    apply_url: part(z.string()).optional(),
    event: z
      .object({
        start: part(TimeValue).optional(),
        end: part(TimeValue).optional(),
        mode: part(Mode).optional(),
        place: part(z.string()).optional(),
      })
      .optional(),
    dates: z
      .array(part(DateWindow).extend({ label: z.string() }))
      .optional()
      .openapi({ description: "按时间先后" }),
    degrees: part(Degrees).optional(),
    majors: part(Texts).optional(),
    requirements: part(Texts).optional(),
    materials: part(Texts).optional(),
    assessment: part(Texts).optional(),
    quota: part(Text).optional(),
    benefits: part(Texts).optional(),
    contacts: part(Texts).optional(),
  })
  .openapi("ProgramFields");
export type ProgramFields = z.infer<typeof ProgramFields>;

// A cohort to download (design §13): each program as the table has it, with every field, its
// evidence and the notice it came from.
export const ProgramExport = z
  .object({
    cohort: Int,
    programs: z.array(TableProgram.extend({ fields: ProgramFields })),
  })
  .openapi("ProgramExport");

export const ExportQuery = ProgramTableQuery.extend({
  format: z.enum(["csv", "json"]).openapi({
    description:
      "`csv` 只带总表那几列，UTF-8 加 BOM，Excel 直接打开；`json` 带全部字段、证据和原文链接",
  }),
});

export const ProgramDetail = z
  .object({
    id: Int,
    school: z.object({
      name: z.string(),
      tier: z.string().nullable(),
      logo: z.string().nullable().openapi({ description: "校徽的地址，没有为空" }),
    }),
    college: z.object({ id: Int, name: z.string(), region: z.string() }),
    cohort: Int,
    kind: Kind,
    name: z.string(),
    apply_start: UnixSeconds.nullable(),
    apply_deadline: UnixSeconds.nullable(),
    closes_at: ClosesAt,
    subscribers: Int.openapi({ description: "订阅人数" }),
    disputed: z.boolean().openapi({ description: "有争议" }),
    verified: z.union([
      z.object({ by: z.string(), at: UnixSeconds }).openapi("Verified"),
      z.null(),
    ]),
    notice: Notice.openapi({ description: "原文，选法同总表" }),
    fields: ProgramFields,
  })
  .openapi("ProgramDetail");

// Why an attachment's words aren't in the snapshot (design §7.4).
export const AttachmentFailureKind = z
  .enum(["download_failed", "too_large", "unreadable"])
  .openapi("AttachmentFailureKind", {
    description:
      "download_failed：没下载成，比如超时、HTTP 403、返回的是网页；too_large：超过 10MB；unreadable：文件读不出来，文件照样上传",
  });
export type AttachmentFailureKind = z.infer<typeof AttachmentFailureKind>;

export const Attachment = z
  .object({
    position: Int,
    name: z.string(),
    content_type: z.string(),
    size: Int.nullable().openapi({
      description: "字节数；为空是没下载成、抓取节点还没传上文件，或者抽取没找到项目、不留文件",
    }),
    failure: z.union([AttachmentFailureKind, z.null()]).openapi({
      description:
        "没读成的原因；为空是没记下没读成：读成了（可能本来就没有文字），或者是记下原因以前存的",
    }),
    detail: z.string().openapi({ description: "具体原因，比如 HTTP 403" }),
  })
  .openapi("Attachment");
export type Attachment = z.infer<typeof Attachment>;

export const ProgramVersions = z
  .object({
    versions: z.array(
      z.object({
        number: Int,
        role: Role,
        changes: z.array(z.string()).openapi({
          description: "改了的字段的键：分部分的字段一部分一个，比如 apply:end、dates:初试",
        }),
        notice: Notice,
        snapshot: z.object({ id: Int, fetched_at: UnixSeconds }),
        attachments: z.array(Attachment),
      }),
    ),
  })
  .openapi("ProgramVersions");

export const SnapshotDetail = z
  .object({
    id: Int,
    fetched_at: UnixSeconds,
    notice: Notice,
    html: z.string().openapi({ description: "按白名单净化过，不含脚本、样式和图片" }),
    attachments: z.array(Attachment),
  })
  .openapi("SnapshotDetail");

// One's own record of applying to a program (design §9.4): how far it went, in any order.
export const STAGES = [
  "want",
  "applied",
  "submitted",
  "admitted",
  "excellent",
  "failed",
  "gave_up",
] as const;
export const Stage = z.enum(STAGES, named("进度")).openapi({
  description: "想报、已报名、已交材料、入营、优营、未通过、放弃",
});
export type Stage = z.infer<typeof Stage>;
export const ApplicationInput = z
  .strictObject({
    stage: Stage,
    note: z.string(named("备注")).trim().max(1000),
  })
  .openapi("ApplicationInput");
export const Application = z
  .object({
    program: TableProgram,
    stage: Stage,
    note: z.string(),
    updated_at: UnixSeconds,
  })
  .openapi("Application");
export const Applications = z
  .object({
    counts: z
      .array(z.object({ stage: Stage, count: Int }))
      .openapi({ description: "各进度各有几条，按进度的顺序，不看筛选" }),
    applications: z
      .array(Application)
      .openapi({ description: "还没截止的按截止排在前，截止了的在后" }),
  })
  .openapi("Applications");

// What members make of a college (design §9.3), from the admins' presets.
export const TagColor = z.enum(TAG_COLORS, named("颜色")).openapi("TagColor");
export const TagInput = z
  .strictObject({
    name: z.string(named("标签名")).trim().min(1).max(20),
    description: z.string(named("说明")).trim().min(1).max(200),
    color: TagColor,
  })
  .openapi("TagInput");
export const TagPatch = TagInput.extend({
  sort: Int.min(1).openapi({ description: "排第几，从 1 起；别的往后挪" }),
})
  .partial()
  .refine((value) => Object.keys(value).length > 0, "请填写要修改的字段")
  .openapi("TagPatch");
export const CollegeTag = z
  .object({ id: Int, name: z.string(), description: z.string(), color: TagColor, sort: Int })
  .openapi("CollegeTag");
export const AdminTag = CollegeTag.extend({
  voters: Int.openapi({ description: "在各学院贴过它的有几个人，删除前提示用" }),
}).openapi("AdminTag");
// A preset on a college's page: how many put it on, and whether oneself did.
export const CollegeTagCount = CollegeTag.omit({ sort: true })
  .extend({ count: Int, mine: z.boolean() })
  .openapi("CollegeTagCount");
export const ShownTags = z
  .array(z.object({ name: z.string(), color: TagColor, count: Int }))
  .openapi({
    description: `有人贴的学院标签和人数，按预设的顺序；${TAG_THRESHOLD} 人以上贴的才算学院的标签，能用来筛选`,
  });
export const TagVote = z
  .object({
    id: Int,
    user: z.object({ id: Int, display_name: z.string(), avatar_url: z.string().nullable() }),
    created_at: UnixSeconds,
  })
  .openapi("TagVote");
