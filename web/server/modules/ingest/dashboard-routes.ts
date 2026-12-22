import { createRoute, z } from "@hono/zod-openapi";
import {
  authorize,
  createRouter,
  errorResponse,
  IdParam,
  Int,
  IntParam,
  Page,
  UnixSeconds,
} from "../../platform/http.ts";
import { IsoDate } from "../programs/schemas.ts";
import { crawlDay } from "./dashboard.ts";
import { PageQuery, RunSummary } from "../sources/schemas.ts";
import { AttachmentFailure, CrawlSort, CrawlStatus, NoticeFailure } from "./schemas.ts";
import { requeueSnapshot } from "./queue.ts";
import { PURPOSES } from "./service.ts";

// The crawl dashboard (design §7.5), for members.

const Tokens = z.object({ input_tokens: Int, output_tokens: Int });

const Title = z.string().nullable().openapi({ description: "通知的标题；为空是没有这条通知" });

const CrawlRun = RunSummary.extend({
  new_count: Int.openapi({ description: "第一次见到的通知数" }),
  useful_count: Int.openapi({ description: "其中抽取出项目的" }),
  new_notices: z
    .array(
      z.object({
        title: z.string(),
        url: z.string(),
        waiting: z.boolean().openapi({ description: "在等抽取" }),
        programs: z
          .array(z.object({ id: Int, name: z.string() }))
          .openapi({ description: "抽取出的、没有删除的项目；为空是还没抽取、无关或项目已删除" }),
      }),
    )
    .openapi({ description: "这一轮第一次见到的通知，有项目的在前，最多列 20 条" }),
  notice_failures: z
    .array(NoticeFailure.extend({ title: Title }))
    .openapi({ description: "没抓成的通知，最多列 20 条" }),
  attachment_failures: z
    .array(AttachmentFailure.extend({ notice_title: Title }))
    .openapi({ description: "抓到的通知里没读成的附件，最多列 20 个" }),
}).openapi("CrawlRun");

const CrawlDay = Page(
  z.object({
    id: Int,
    url: z.string(),
    section: z.string(),
    college: z.string(),
    school: z.string(),
    failing: z.boolean().openapi({ description: "到这一天为止最近 2 轮都没读到列表" }),
    stale: z.boolean().openapi({ description: "旺季里 30 天没有新通知" }),
    runs: z.array(CrawlRun).openapi({ description: "这一天的各轮，先抓的在前" }),
    extraction_failures: z
      .array(z.object({ snapshot_id: Int, title: z.string(), error: z.string() }))
      .openapi({ description: "这一天最后一次抽取没成的通知，最多列 20 条" }),
    extraction_failure_count: Int,
    usage: Tokens.openapi({ description: "这一天这个来源的模型用量" }),
  }),
)
  .extend({
    date: IsoDate,
    crawler_seen_at: UnixSeconds.nullable().openapi({
      description: "抓取节点上次来领活的时间；为空是还没来过",
    }),
    waiting: Int.openapi({ description: "现在等抽取的通知数；没抽取成、要等下一轮的不算" }),
    usage: z
      .array(Tokens.extend({ purpose: z.enum(PURPOSES), model: z.string(), calls: Int }))
      .openapi({ description: "这一天按用途和模型的总用量" }),
    crawled: Int.openapi({ description: "这一天抓过的来源数；这几个数都按搜索算，不管 status" }),
    failing: Int.openapi({ description: "标红的来源数" }),
    stale: Int.openapi({ description: "标黄的来源数" }),
    failed: Int.openapi({
      description: "这一天有一轮没读到列表、或有通知和附件没抓成、没抽取成的来源数",
    }),
    new: Int.openapi({ description: "这一天有新通知的来源数" }),
  })
  .openapi("CrawlDay");

export const dashboardRoutes = createRouter()
  .openapi(
    createRoute({
      method: "get",
      path: "/crawl-runs",
      summary: "抓取看板",
      description:
        "某天（北京时间，默认今天）抓过的来源和各轮的结果、用量，标红、标黄的在前；可以按学校、学院、栏目和网址搜索，按状态筛选，换排序（总体设计 §7.5）。",
      request: {
        query: PageQuery.extend({
          date: IsoDate.optional(),
          source_id: IntParam.optional(),
          status: CrawlStatus.optional(),
          sort: CrawlSort.optional(),
        }),
      },
      responses: {
        200: { description: "这一天的抓取", content: { "application/json": { schema: CrawlDay } } },
        401: errorResponse("没有登录"),
        403: errorResponse("账号已冻结"),
      },
    }),
    async (c) => {
      authorize(c, "read");
      return c.json(await crawlDay(c.req.valid("query")), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/snapshots/{id}/extraction",
      summary: "重新抽取",
      description:
        "把快照重新排进抽取的队里，抓取节点领到就抽（总体设计 §8.2）；只能是通知最新的那份。",
      request: { params: IdParam },
      responses: {
        204: { description: "已排队" },
        401: errorResponse("没有登录"),
        403: errorResponse("不是管理员"),
        404: errorResponse("快照不存在"),
        409: errorResponse("这条通知有更新的快照"),
      },
    }),
    async (c) => {
      const { id } = authorize(c, "admin");
      await requeueSnapshot(id, c.req.valid("param").id);
      return c.body(null, 204);
    },
  );
