import { z } from "@hono/zod-openapi";
import { Int, named, Page, PageParams, UnixSeconds } from "../../platform/http.ts";

// 求收录 (design §10.1): a college from the list, or one by name under a school from the list or
// a school by name too.
export const REQUEST_STATUSES = ["queued", "onboarding", "included", "unavailable"] as const;
export const RequestStatus = z.enum(REQUEST_STATUSES, named("进度")).openapi("RequestStatus", {
  description: "排队中、接入中、已收录、暂时无法抓取",
});
export type RequestStatus = z.infer<typeof RequestStatus>;
const SchoolName = z.string(named("学校名称")).trim().min(1).max(200);
const CollegeName = z.string(named("学院名称")).trim().min(1).max(200);
const asked = {
  url_hint: z
    .url({ protocol: /^https?$/, ...named("通知列表页的链接") })
    .max(2000)
    .nullable()
    .default(null),
  note: z.string(named("备注")).trim().max(500).default(""),
};
export const InclusionRequestInput = z
  .union([
    z.strictObject({ college_id: Int.positive(), ...asked }),
    z.strictObject({ school_id: Int.positive(), college_name: CollegeName, ...asked }),
    z.strictObject({ school_name: SchoolName, college_name: CollegeName, ...asked }),
  ])
  .openapi("InclusionRequestInput");
// An admin moves it along, or matches it to the list.
export const InclusionRequestPatch = z
  .union([
    z.strictObject({
      status: z.literal("unavailable"),
      reason: z.string(named("暂时无法抓取的原因")).trim().min(1).max(500),
    }),
    z.strictObject({ status: z.enum(["queued", "onboarding", "included"], named("进度")) }),
    z.strictObject({ college_id: Int.positive() }),
    z.strictObject({ school_id: Int.positive() }),
  ])
  .openapi("InclusionRequestPatch");
export const RequestQuery = PageParams.extend({ status: RequestStatus.default("queued") });
export const InclusionRequest = z
  .object({
    id: Int,
    school: z.object({ id: Int.nullable(), name: z.string() }),
    college: z.object({ id: Int.nullable(), name: z.string() }),
    url_hint: z.string().nullable(),
    note: z.string(),
    status: RequestStatus,
    reason: z.string().nullable(),
    votes: Int.openapi({ description: "同求的人数，提的人也算" }),
    mine: z.boolean().openapi({ description: "自己同求了没有，关注了这个学院也算（禁言的不算）" }),
    following: z
      .boolean()
      .openapi({ description: "自己关注了这个学院没有；关注算的同求，取消关注才撤" }),
    created_at: UnixSeconds,
  })
  .openapi("InclusionRequest");
export const InclusionRequestList = Page(InclusionRequest).extend({
  counts: z.array(z.object({ status: RequestStatus, count: Int })),
});
