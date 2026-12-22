import { createRoute, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { AppError } from "../../platform/errors.ts";
import {
  bearerToken,
  createRouter,
  errorResponse,
  IdParam,
  Int,
  IntParam,
  param,
  UnixSeconds,
} from "../../platform/http.ts";
import { ApplyValue, IsoDate, Kind } from "../programs/schemas.ts";
import { getAttachmentFile } from "../programs/service.ts";
import { Failure, ListedItem } from "../sources/schemas.ts";
import {
  AttachmentFailure,
  AttachmentInfo,
  Detail,
  ExtractedProgram,
  MB,
  NoticeFailure,
  Usage,
} from "./schemas.ts";
import { finishExtraction, takeExtraction } from "./queue.ts";
import {
  markRemoved,
  PURPOSES,
  recordListing,
  recordProbe,
  recordRun,
  recordScreening,
  recordSnapshot,
  storeAttachmentFile,
  takeWork,
} from "./service.ts";
import { crawlerTokenId } from "./tokens.ts";

// The crawler's side of api.md §6. Requests leave out what they don't have instead of sending
// null, which is how the crawler's Pydantic models dump them; responses spell nulls out.

type CrawlerEnv = { Variables: { crawlerTokenId: number } };

const authenticate = createMiddleware<CrawlerEnv>(async (c, next) => {
  const token = bearerToken(c);
  const id = token === undefined ? null : await crawlerTokenId(token);
  if (id === null) throw new AppError(401, "invalid_token", "抓取节点令牌无效或已作废");
  c.set("crawlerTokenId", id);
  await next();
});

const security = [{ crawlerToken: [] }];
const unauthorized = errorResponse("抓取节点令牌无效或已作废");
const noContent = { description: "已记下" };

const Config = z
  .record(z.string(), z.unknown())
  .openapi("Config", { description: "抓取节点自己的配置，格式由抓取节点定" });
const Work = z
  .object({
    sources: z.array(
      z
        .object({
          id: Int,
          url: z.string(),
          browser: z.boolean(),
          keep_all: z
            .boolean()
            .openapi({ description: "全收：每条新通知都送去抽取，不看初筛的分数" }),
          config: z.union([Config, z.null()]),
          backfill: z.boolean().openapi({
            description: "往回翻页，补上前三年的通知：第一次抓，或者上次往回翻没读到列表",
          }),
        })
        .openapi("WorkSource"),
    ),
    probes: z.array(
      z
        .object({
          id: Int,
          url: z.string(),
          browser: z.boolean(),
          config: z.union([Config, z.null()]),
        })
        .openapi("WorkProbe"),
    ),
  })
  .openapi("Work");

const ListingResult = z
  .object({
    pending: z.array(
      z
        .object({
          id: Int,
          url: z.string(),
          title: z.string(),
          published_on: IsoDate.nullable(),
          step: z.enum(["screen", "fetch"]).openapi({
            description:
              "screen：还没初筛；fetch：要抓正文，初筛通过、还没抓过的，或者项目还没截止、这一轮还没抓过的",
          }),
        })
        .openapi("PendingNotice"),
    ),
  })
  .openapi("ListingResult");

export const ExtractionContext = z
  .object({
    published_on: IsoDate.nullable(),
    colleges: z.array(z.object({ id: Int, name: z.string() }).openapi("CollegeRef")),
    programs: z.array(
      z
        .object({
          id: Int,
          college_id: Int,
          cohort: Int,
          kind: Kind,
          name: z.string(),
          apply: z.union([ApplyValue, z.null()]),
        })
        .openapi("ProgramCandidate"),
    ),
  })
  .openapi("ExtractionContext");

const SnapshotResult = z
  .object({
    snapshot_id: Int,
    missing_files: z.array(Int).openapi({ description: "还没上传文件的附件序号" }),
  })
  .openapi("SnapshotResult");

const ExtractionTask = z
  .object({
    id: Int,
    snapshot_id: Int,
    title: z.string().openapi({ description: "通知的标题" }),
    html: z.string().openapi({ description: "正文；为空是通知就是一个文件" }),
    attachments: z.array(AttachmentInfo),
    context: ExtractionContext,
  })
  .openapi("ExtractionTask");

// Each picture read, read again and each check is a call of its own.
const Spent = z.array(Usage).max(5000);
const Extraction = z
  .strictObject({
    programs: z
      .array(ExtractedProgram)
      .max(50)
      .refine((programs) => {
        const ids = programs.flatMap((p) => p.program_id ?? []);
        return new Set(ids).size === ids.length;
      }, "同一个项目只能出现一次"),
    usage: Spent,
  })
  .openapi("Extraction", { description: "通知涉及的项目；一个都没有就是无关" });
const FailedExtraction = z
  .strictObject({
    error: z.string().min(1).max(1000).openapi({ description: "原因" }),
    usage: Spent,
  })
  .openapi("FailedExtraction", { description: "没抽取成；下一轮开始后再领" });

const limit = (maxSize: number, message: string) =>
  bodyLimit({
    maxSize,
    onError() {
      throw new AppError(413, "too_large", message);
    },
  });

const router = createRouter<CrawlerEnv>();
router.use("/crawler/*", authenticate, limit(50 * MB, "内容太大"));

export const ingestRoutes = router
  .openapi(
    createRoute({
      method: "get",
      path: "/crawler/work",
      summary: "领活",
      security,
      responses: {
        200: { description: "要做的事", content: { "application/json": { schema: Work } } },
        401: unauthorized,
      },
    }),
    async (c) => c.json(await takeWork(c.var.crawlerTokenId, new Date()), 200),
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/crawler/sources/{id}/listing",
      summary: "交来源列表页上的条目",
      security,
      request: {
        params: IdParam,
        body: {
          content: {
            "application/json": {
              schema: z.strictObject({ items: z.array(ListedItem).max(5000) }).openapi("Listing"),
            },
          },
        },
      },
      responses: {
        200: {
          description: "这个来源要接着处理的通知：没初筛的，要抓正文的",
          content: { "application/json": { schema: ListingResult } },
        },
        401: unauthorized,
        404: errorResponse("来源不存在"),
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      return c.json(await recordListing(id, c.req.valid("json").items), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/crawler/sources/{id}/screening",
      summary: "交初筛的分数",
      security,
      request: {
        params: IdParam,
        body: {
          content: {
            "application/json": {
              schema: z
                .strictObject({
                  results: z
                    .array(
                      z
                        .strictObject({
                          notice_id: Int,
                          score: z.number().min(0).max(1),
                          screened_in: z.boolean(),
                        })
                        .openapi("ScreeningResult"),
                    )
                    .min(1)
                    .max(5000),
                  usage: z.array(Usage).max(5000),
                })
                .openapi("Screening"),
            },
          },
        },
      },
      responses: { 204: noContent, 401: unauthorized, 404: errorResponse("来源不存在") },
    }),
    async (c) => {
      const { results, usage } = c.req.valid("json");
      await recordScreening(c.req.valid("param").id, results, usage);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/crawler/notices/{id}/snapshot",
      summary: "交抓到的正文和附件的文字",
      security,
      request: {
        params: IdParam,
        body: {
          content: {
            "application/json": {
              schema: z
                .strictObject({
                  fetched_at: UnixSeconds,
                  html: z.string().max(10 * MB),
                  text: z.string().max(2 * MB),
                  attachments: z.array(AttachmentInfo).max(50),
                  usage: Spent.openapi({ description: "读图片的模型调用" }),
                })
                .openapi("Snapshot"),
            },
          },
        },
      },
      responses: {
        200: {
          description: "快照的编号、还缺的附件文件",
          content: { "application/json": { schema: SnapshotResult } },
        },
        401: unauthorized,
        404: errorResponse("通知不存在"),
      },
    }),
    async (c) => {
      const { fetched_at, ...snapshot } = c.req.valid("json");
      const result = await recordSnapshot(c.req.valid("param").id, {
        ...snapshot,
        fetched_at: new Date(fetched_at * 1000),
      });
      return c.json(result, 200);
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/crawler/snapshots/{id}/attachments/{position}",
      summary: "上传一个附件的文件，请求体就是文件本身，最大 10MB",
      security,
      middleware: [limit(10 * MB, "文件太大")] as const,
      request: {
        params: z.object({ id: IntParam, position: param(Int.min(0)) }),
        body: {
          content: {
            "application/octet-stream": { schema: z.string().openapi({ format: "binary" }) },
          },
        },
      },
      responses: {
        204: noContent,
        401: unauthorized,
        404: errorResponse("附件不存在"),
        413: errorResponse("文件太大"),
      },
    }),
    async (c) => {
      const { id, position } = c.req.valid("param");
      await storeAttachmentFile(id, position, Buffer.from(await c.req.arrayBuffer()));
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/crawler/snapshots/{id}/attachments/{position}",
      summary: "取一个附件的文件",
      security,
      request: { params: z.object({ id: IntParam, position: param(Int.min(0)) }) },
      responses: {
        200: {
          description: "附件的文件",
          content: {
            "application/octet-stream": { schema: z.string().openapi({ format: "binary" }) },
          },
        },
        401: unauthorized,
        404: errorResponse("附件不存在，或没有保存文件"),
      },
    }),
    async (c) => {
      const { id, position } = c.req.valid("param");
      const { data } = await getAttachmentFile(id, position);
      return c.body(new Uint8Array(data), 200, { "Content-Type": "application/octet-stream" });
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/crawler/extractions",
      summary: "领一份要抽取的快照",
      description: "按进队的先后；同一所学校一次只发一份，交了结果才发下一份",
      security,
      responses: {
        200: {
          description: "要抽取的快照和抽取要对照的学院、项目",
          content: { "application/json": { schema: ExtractionTask } },
        },
        204: { description: "现在没有" },
        401: unauthorized,
      },
    }),
    async (c) => {
      const task = await takeExtraction(c.var.crawlerTokenId, new Date());
      return task ? c.json(task, 200) : c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/crawler/extractions/{id}",
      summary: "交抽取的结果，或者没抽取成的原因",
      description: "网站按总体设计 §8.3 检查、§8.4 归并；过不了检查的进审核页。重复交只算第一次",
      security,
      request: {
        params: IdParam,
        body: {
          content: { "application/json": { schema: z.union([Extraction, FailedExtraction]) } },
        },
      },
      responses: { 204: noContent, 401: unauthorized, 404: errorResponse("没有领过这次抽取") },
    }),
    async (c) => {
      await finishExtraction(c.req.valid("param").id, c.req.valid("json"));
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/crawler/notices/{id}/removed",
      summary: "通知打不开了（404、410）",
      security,
      request: { params: IdParam },
      responses: { 204: noContent, 401: unauthorized, 404: errorResponse("通知不存在") },
    }),
    async (c) => {
      await markRemoved(c.req.valid("param").id);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/crawler/runs",
      summary: "交一个来源这一轮的结果",
      security,
      request: {
        body: {
          content: {
            "application/json": {
              schema: z
                .strictObject({
                  source_id: Int,
                  started_at: UnixSeconds,
                  finished_at: UnixSeconds,
                  failure: Failure.optional().openapi({ description: "不写就是列表读到了" }),
                  detail: Detail.optional(),
                  listed: Int.min(0),
                  notice_failures: z.array(NoticeFailure).max(5000),
                  attachment_failures: z
                    .array(AttachmentFailure)
                    .max(100)
                    .default([])
                    .openapi({ description: "抓到的通知里没读成的附件，最多列前 100 个" }),
                  attachment_failure_count: Int.min(0)
                    .default(0)
                    .openapi({ description: "抓到的通知里没读成的附件一共几个" }),
                  usage: z
                    .array(
                      Usage.extend({ purpose: z.enum(PURPOSES).exclude(["probe"]) }).openapi(
                        "RunUsage",
                      ),
                    )
                    .max(5000)
                    .openapi({
                      description: "没随初筛或快照交上来的模型调用：中途失败的",
                    }),
                })
                .refine(
                  (run) => run.attachment_failure_count >= run.attachment_failures.length,
                  "没读成的附件总数不能少于列出的个数",
                )
                .openapi("Run"),
            },
          },
        },
      },
      responses: { 204: noContent, 401: unauthorized, 404: errorResponse("来源不存在") },
    }),
    async (c) => {
      const { started_at, finished_at, ...run } = c.req.valid("json");
      await recordRun({
        ...run,
        started_at: new Date(started_at * 1000),
        finished_at: new Date(finished_at * 1000),
      });
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/crawler/probes/{id}",
      summary: "交试抓的结果",
      security,
      request: {
        params: IdParam,
        body: {
          content: {
            "application/json": {
              schema: z
                .strictObject({
                  items: z.array(ListedItem).max(5000),
                  suggested_config: Config.optional(),
                  failure: Failure.optional(),
                  detail: Detail.optional(),
                  usage: z.array(Usage).max(100),
                })
                .openapi("ProbeReport"),
            },
          },
        },
      },
      responses: { 204: noContent, 401: unauthorized, 404: errorResponse("试抓不存在") },
    }),
    async (c) => {
      await recordProbe(c.req.valid("param").id, c.req.valid("json"));
      return c.body(null, 204);
    },
  );

ingestRoutes.openAPIRegistry.registerComponent("securitySchemes", "crawlerToken", {
  type: "http",
  scheme: "bearer",
});

// The crawler's half of the API, from which the crawler generates its types (api.md §6).
export function crawlerApiDocument() {
  return `${JSON.stringify(
    ingestRoutes.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "鼠钟抓取节点接口", version: "1" },
      servers: [{ url: "/api/v1" }],
    }),
    null,
    2,
  )}\n`;
}
