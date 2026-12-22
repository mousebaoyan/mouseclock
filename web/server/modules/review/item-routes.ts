import { createRoute, z } from "@hono/zod-openapi";
import {
  authorize,
  createRouter,
  errorResponse,
  IdParam,
  Int,
  named,
  PageParams,
  UnixSeconds,
  json,
} from "../../platform/http.ts";
import { ExtractionContext } from "../crawl/routes.ts";
import { ExtractedProgram } from "../crawl/schemas.ts";
import { REASONS } from "../programs/record.ts";
import { Attachment, Cohort, Evidence, Kind, StoredValue } from "../programs/schemas.ts";
import {
  acceptReviewItem,
  correctReviewItem,
  listMergeTargets,
  listReviewItems,
  mergeProgramInto,
  rejectReviewItem,
  removeProgram,
} from "./items.ts";
import { Correction } from "./schemas.ts";

// The review page's half that is about extractions (design §12.2).

const Reason = z.enum(REASONS).openapi("ReviewReason", {
  description:
    "unparsed_date：时间原文待人工确认；" +
    "no_deadline：报名通知没有截止；conflicts_edit：和人改的值冲突；implausible：明显不对；evidence_not_found：证据找不到；evidence_in_picture：证据出自图片或扫描件；low_confidence：置信度低；unknown_program：编号对不上；unknown_college：学院对不上；implausible_cohort：届不对；possible_duplicate：可能重复",
});

const ReviewItem = z
  .object({
    id: Int,
    created_at: UnixSeconds,
    notice: z.object({
      title: z.string(),
      url: z.string(),
      snapshot_id: Int,
      attachments: z
        .array(Attachment)
        .openapi({ description: "快照的附件；没读成的，抽取没看到它们" }),
    }),
    program: z
      .object({
        id: Int,
        name: z.string(),
        college: z.string(),
        school: z.string(),
        times: z
          .array(z.object({ field: z.string(), value: StoredValue }))
          .openapi({ description: "项目现在的报名、活动和其他时间，改正时照着填" }),
      })
      .nullable()
      .openapi({ description: "条目说的项目；还没归并的为空" }),
    field: z
      .object({
        key: z.string(),
        version: Int,
        value: StoredValue,
        evidence: z.array(Evidence),
        confidence: z.number(),
        current: z
          .object({
            value: StoredValue.nullable(),
            version: Int.nullable().openapi({ description: "为空是人改的" }),
          })
          .nullable()
          .openapi({ description: "这个字段现在的值和来自哪一版；为空是表上还没有" }),
      })
      .nullable()
      .openapi({ description: "字段的条目：哪一版抽出来的什么值" }),
    extracted: ExtractionContext.omit({ published_on: true })
      .extend({ program: ExtractedProgram })
      .nullable()
      .openapi({
        description:
          "项目的条目：抽出来的项目，以及这所学校的学院和项目，供选择；没写截止的只看通知，为空",
      }),
  })
  .openapi("ReviewItem");

const ReviewItems = z
  .object({
    reason: Reason,
    counts: z.record(z.string(), Int).openapi({ description: "各种待审的条数，没有的不列" }),
    items: z.array(ReviewItem),
    total: Int,
    page: Int,
    per_page: Int,
  })
  .openapi("ReviewItems");

const Decision = z
  .strictObject({
    program_id: Int.optional().openapi({ description: "并进哪个项目" }),
    college_id: Int.optional(),
    cohort: Cohort.optional(),
    kind: Kind.optional(),
  })
  .openapi("ReviewDecision", {
    description:
      "编号、学院、届对不上的：选这所学校的一个项目，或者选好它的学院和届（类型不写就照抽出来的）新建，两样只写一样；可能重复的：是重复就写原来的项目，不是就不写；其他的不写",
  });

const MergeTargets = z
  .object({
    programs: z.array(
      z.object({ id: Int, name: z.string(), cohort: Int, kind: Kind, college: z.string() }),
    ),
  })
  .openapi("MergeTargets");

const Merge = z
  .strictObject({ into: Int.openapi({ description: "并进哪个项目" }) })
  .openapi("ProgramMerge");

const Removal = z
  .strictObject({ reason: z.string(named("理由")).trim().min(1).max(500) })
  .openapi("ProgramRemoval");

const errors = {
  400: errorResponse("请求格式有误"),
  401: errorResponse("没有登录"),
  403: errorResponse("账号已冻结、禁言中、L3 以下，或修改权限被收回"),
};

export const reviewItemsRoutes = createRouter()
  .openapi(
    createRoute({
      method: "get",
      path: "/review-items",
      summary: "待审的条目",
      description: "抽取拿不准的字段和归并，一次列一种；不指定的话列第一种有条目的。",
      request: { query: PageParams.extend({ reason: Reason.optional() }) },
      responses: {
        200: { description: "条目，先来的在前", content: json(ReviewItems) },
        ...errors,
      },
    }),
    async (c) => {
      authorize(c, "edit");
      return c.json(await listReviewItems(c.req.valid("query")), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/review-items/{id}/accept",
      summary: "通过",
      description: "效果见总体设计 §12.2。",
      request: { params: IdParam, body: { required: true, content: json(Decision) } },
      responses: {
        204: { description: "已通过" },
        ...errors,
        404: errorResponse("条目不存在，或者选的项目、学院不是这所学校的"),
        409: errorResponse("已经处理过了，或者这条通知已经是所选项目的版本"),
      },
    }),
    async (c) => {
      const { id } = authorize(c, "edit");
      await acceptReviewItem(
        { user_id: id, via: "web" },
        c.req.valid("param").id,
        c.req.valid("json"),
      );
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/review-items/{id}/reject",
      summary: "驳回",
      description: "这一条抽出来的不算；效果见总体设计 §12.2。",
      request: { params: IdParam },
      responses: {
        204: { description: "已驳回" },
        ...errors,
        404: errorResponse("条目不存在"),
        409: errorResponse("已经处理过了"),
      },
    }),
    async (c) => {
      const { id } = authorize(c, "edit");
      await rejectReviewItem({ user_id: id, via: "web" }, c.req.valid("param").id);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/review-items/{id}/correct",
      summary: "改正",
      description:
        "填上对的值，一次改好并关掉这一条：算一次人工修改，依据是这条通知的链接。没写截止的要补上截止或额满即止。",
      request: { params: IdParam, body: { required: true, content: json(Correction) } },
      responses: {
        204: { description: "已改正" },
        ...errors,
        404: errorResponse("条目不存在"),
        409: errorResponse("已经处理过了"),
      },
    }),
    async (c) => {
      const { id } = authorize(c, "edit");
      await correctReviewItem(
        { user_id: id, via: "web" },
        c.req.valid("param").id,
        c.req.valid("json"),
      );
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/programs/{id}/merge-targets",
      summary: "能合并到哪些项目",
      request: { params: IdParam },
      responses: {
        200: {
          description: "这所学校的别的项目，同学院、同届的在前",
          content: json(MergeTargets),
        },
        ...errors,
        403: errorResponse("只有管理员能合并"),
      },
    }),
    async (c) => {
      authorize(c, "admin");
      return c.json(await listMergeTargets(c.req.valid("param").id), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/programs/{id}/merge",
      summary: "合并到其他项目",
      description:
        "这个项目其实是所选的那个的，比如它的后续通知被当成了新项目。效果见总体设计 §12.2，不能撤销。",
      request: { params: IdParam, body: { required: true, content: json(Merge) } },
      responses: {
        204: { description: "已合并" },
        ...errors,
        403: errorResponse("只有管理员能合并"),
        404: errorResponse("项目不存在，或者所选的不是这所学校的"),
      },
    }),
    async (c) => {
      const { id } = authorize(c, "admin");
      await mergeProgramInto(
        { user_id: id, via: "web" },
        c.req.valid("param").id,
        c.req.valid("json").into,
      );
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "delete",
      path: "/programs/{id}",
      summary: "删除项目",
      description:
        "比如不该收的通知建的项目。软删除，版本、快照和记录都留着；它待审的条目一起关掉，理由记进操作日志。",
      request: { params: IdParam, body: { required: true, content: json(Removal) } },
      responses: {
        204: { description: "已删除" },
        ...errors,
        403: errorResponse("只有管理员能删除"),
        404: errorResponse("项目不存在"),
      },
    }),
    async (c) => {
      const { id } = authorize(c, "admin");
      await removeProgram(
        { user_id: id, via: "web" },
        c.req.valid("param").id,
        c.req.valid("json").reason,
      );
      return c.body(null, 204);
    },
  );
