import { z } from "@hono/zod-openapi";
import { VIAS } from "../../platform/access.ts";
import { Int, named, Page, PageParams, UnixSeconds } from "../../platform/http.ts";
import { fieldLabel, fieldOf, isColumn, type FieldType } from "../programs/fields.ts";
import {
  ApplyUrl,
  Cohort,
  DateWindow,
  DegreeList,
  Kind,
  Mode,
  ProgramName,
  StoredValue,
  Text,
  Texts,
  TimeValue,
} from "../programs/schemas.ts";

const DisputeResult = z.enum(["corrected", "confirmed"]);
export type DisputeResult = z.infer<typeof DisputeResult>;

// Why a change is asked for or made, by a direct edit or an edit request alike.
const Reason = z.string(named("理由")).trim().min(1).max(500);
const Basis = z
  .string(named("依据"))
  .trim()
  .min(1)
  .max(2000)
  .openapi({ description: "原文或截图的链接，或者一句说明" });

// What each type of place can be set to (design §12.1).
const VALUES: Record<FieldType, z.ZodType<StoredValue>> = {
  name: ProgramName,
  cohort: Cohort,
  kind: Kind,
  time: TimeValue,
  flag: z.literal(true),
  url: ApplyUrl,
  mode: Mode,
  text: Text,
  list: Texts,
  degrees: DegreeList,
  window: DateWindow,
};

// One of the other dates is `dates:` and its label as DateItem trims it: 1–50 characters, with no
// space at either end.
function typeOf(field: string) {
  if (field.startsWith("dates:") && !/^dates:\S(?:[\s\S]{0,48}\S)?$/.test(field)) return undefined;
  return field === "dates" ? undefined : fieldOf(field)?.type;
}

const FieldName = z
  .string()
  .refine((field) => typeOf(field) !== undefined, "不知道说的是哪一处")
  .openapi({
    description:
      "哪一处：字段的键（分部分的字段一部分一个，比如 apply:end、dates:初试），或者 name、cohort、kind",
  });
const NewValue = StoredValue.nullable().openapi({ description: "改成什么，为空是清空" });

// The change with its value checked by the place's type.
function checked<T extends { field: string; value: StoredValue | null }>(
  change: T,
  ctx: z.RefinementCtx,
): T {
  if (change.value === null) {
    if (!isColumn(change.field)) return change;
    ctx.addIssue({
      code: "custom",
      path: ["value"],
      message: `${fieldLabel(change.field)}不能清空`,
    });
    return z.NEVER;
  }
  const type = typeOf(change.field);
  const parsed = type && VALUES[type].safeParse(change.value);
  if (parsed?.success) return { ...change, value: parsed.data };
  ctx.addIssue({
    code: "custom",
    path: ["value"],
    message: `${fieldLabel(change.field)}的写法不对`,
  });
  return z.NEVER;
}

const Changes = z
  .array(z.strictObject({ field: FieldName, value: NewValue }).transform(checked))
  .min(1)
  .max(100)
  .refine(
    (changes) => new Set(changes.map(({ field }) => field)).size === changes.length,
    "同一处改了两次",
  );

// What an item on the review page should have been, set there and then (design §12.2).
export const Correction = z.strictObject({ changes: Changes }).openapi("ReviewCorrection");
export type Correction = z.output<typeof Correction>;

// A direct edit (design §12.4): what it changes and why.
export const ProgramEdit = z
  .strictObject({ changes: Changes, reason: Reason, basis: Basis })
  .openapi("ProgramEdit");
export type ProgramEdit = z.output<typeof ProgramEdit>;

export const Edit = z
  .object({
    id: Int,
    field: z.string().openapi({ description: "字段的键，或 name、cohort、kind" }),
    old_value: StoredValue.nullable().openapi({ description: "为空是原来没有" }),
    new_value: StoredValue.nullable().openapi({ description: "为空是清空了" }),
    reason: z.string().nullable().openapi({ description: "撤销的为空" }),
    basis: z.string().nullable().openapi({ description: "撤销的为空" }),
    user: z.object({ id: Int, display_name: z.string() }),
    via: z.enum(VIAS),
    reverts_id: Int.nullable().openapi({ description: "撤销的是哪一次" }),
    feedback_id: Int.nullable().openapi({ description: "照哪条修改申请改的" }),
    reverted: z.boolean().openapi({ description: "这一次被撤销过" }),
    created_at: UnixSeconds,
  })
  .openapi("Edit");

export const ProgramEdits = z.object({ edits: z.array(Edit) }).openapi("ProgramEdits");

// A program's edits, with its disputes' reviews (design §12.3).
export const ProgramHistory = ProgramEdits.extend({
  reviews: z
    .array(
      z.object({
        by: z.object({ id: Int, display_name: z.string() }),
        at: UnixSeconds,
        result: DisputeResult,
        note: z.string(),
      }),
    )
    .openapi({ description: "争议的复核，最新的在前" }),
}).openapi("ProgramHistory");

export const RecentEdit = Edit.extend({
  program: z.object({ id: Int, name: z.string(), school: z.string(), college: z.string() }),
}).openapi("RecentEdit");
export const RecentEdits = Page(RecentEdit).openapi("RecentEdits");
export const RecentEditsQuery = PageParams;

export const RevokeResult = z
  .object({
    reverted: Int.openapi({ description: "撤销了几次修改" }),
    kept: Int.openapi({ description: "之后又被别人改过或已经撤销的，没有撤" }),
  })
  .openapi("RevokeResult");

export const EditRevokedUser = z
  .object({
    id: Int,
    display_name: z.string(),
    avatar_url: z.string().nullable(),
    revoked_at: UnixSeconds.openapi({ description: "收回的时间" }),
  })
  .openapi("EditRevokedUser");

// A problem pointed out, or an edit asked for (design §12.1).
export const FeedbackInput = z
  .union([
    z.strictObject({
      kind: z.literal("problem"),
      field: FieldName.nullable().openapi({ description: "为空是说整个项目" }),
      reason: Reason.openapi({ description: "哪里不对" }),
      basis: Basis.nullable().default(null),
    }),
    z.strictObject({
      kind: z.literal("edit"),
      field: FieldName,
      value: NewValue,
      reason: Reason,
      basis: Basis,
    }),
  ])
  .transform((input, ctx) => (input.kind === "edit" ? checked(input, ctx) : input))
  .openapi("FeedbackInput");
export type FeedbackInput = z.output<typeof FeedbackInput>;

export const FEEDBACK_STATUSES = ["pending", "accepted", "rejected", "withdrawn"] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];
const FeedbackKind = z.enum(["problem", "edit"]);
export type FeedbackKind = z.infer<typeof FeedbackKind>;

export const Feedback = z
  .object({
    id: Int,
    program: z.object({ id: Int, name: z.string(), school: z.string(), college: z.string() }),
    kind: FeedbackKind,
    field: z.string().nullable(),
    old_value: StoredValue.nullable().openapi({ description: "提的时候这一处的值" }),
    proposed_value: StoredValue.nullable().openapi({ description: "修改申请改成什么，为空是清空" }),
    reason: z.string(),
    basis: z.string().nullable(),
    status: z.enum(FEEDBACK_STATUSES),
    via: z.enum(VIAS),
    user: z.object({ id: Int, display_name: z.string() }),
    created_at: UnixSeconds,
    review: z
      .object({ by: z.string(), at: UnixSeconds, note: z.string().nullable() })
      .nullable()
      .openapi({ description: "处理的人、时间和说明；还没处理的为空" }),
  })
  .openapi("Feedback");

export const ProgramFeedback = z.object({ feedback: z.array(Feedback) }).openapi("ProgramFeedback");
export const FeedbackPage = Page(Feedback).openapi("FeedbackPage");

// On the review page: what the part is now, and whether it changed since it was given.
export const QueuedFeedback = Feedback.extend({
  current_value: StoredValue.nullable(),
  current_version: Int.nullable().openapi({
    description: "这一处现在的值来自第几版通知；为空是人改的，或者是名称、届、类型",
  }),
  changed: z.boolean().openapi({ description: "提了以后这一处又变过" }),
}).openapi("QueuedFeedback");
export const FeedbackQueue = Page(QueuedFeedback).openapi("FeedbackQueue");

export const FeedbackReview = z.strictObject({
  note: z.string(named("说明")).trim().min(1).max(500),
});

export const DisputeResolution = z
  .strictObject({
    result: DisputeResult.openapi({ description: "改正了，还是确认没错" }),
    note: z.string(named("说明")).trim().min(1).max(500),
  })
  .openapi("DisputeResolution");

export const Disputes = z
  .object({
    disputes: z.array(
      z.object({
        id: Int,
        program: Feedback.shape.program,
        opened_at: UnixSeconds,
        feedback: z
          .array(Feedback)
          .openapi({ description: "上次复核以后的反馈，各带现在的状态：待处理的和驳回了的算人数" }),
      }),
    ),
  })
  .openapi("Disputes");
