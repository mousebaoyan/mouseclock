import { createRoute, z } from "@hono/zod-openapi";
import { can } from "../../platform/access.ts";
import { env } from "../../platform/env.ts";
import {
  authorize,
  createRouter,
  errorResponse,
  Int,
  json,
  Page,
  PageParams,
  unix,
  UnixSeconds,
} from "../../platform/http.ts";
import { listHits, RULES } from "./limits.ts";

const LimitHit = z
  .object({
    id: Int,
    rule: z.enum(RULES).openapi({
      description:
        "超过了哪条上限：未登录的一个 IP `guest`、全部访客合计 `guests`、登录 `login`、成员访问 `member`、提交 `write`、令牌 `agent`、数据下载 `export`、附件 `files`；`busy` 是一天内访问特别多，没有拒绝",
    }),
    user: z
      .object({
        id: Int,
        display_name: z.string(),
        avatar_url: z.string().nullable(),
        url: z.string().openapi({ description: "鼠洞上的主页，封禁在那里" }),
      })
      .nullable()
      .openapi({ description: "访客为 null" }),
    ip: z.string().nullable().openapi({
      description:
        "成员的是最近一次的。站长看到完整的，管理员看到的最后一段是 `*`；全部访客合计的为 null",
    }),
    user_agent: z.string().nullable().openapi({ description: "最近一次的" }),
    path: z.string().nullable().openapi({ description: "最近一次的方法和路径" }),
    times: Int.openapi({ description: "这一天拒绝了几次；`busy` 是访问了几次" }),
    first_at: UnixSeconds,
    last_at: UnixSeconds,
  })
  .openapi("LimitHit");

export const limitRoutes = createRouter().openapi(
  createRoute({
    method: "get",
    path: "/admin/limit-hits",
    summary: "异常访问",
    description: "超过访问上限的成员和访客，每人每天每条上限一项，最近的在前，留 180 天。",
    request: { query: PageParams.extend({ who: z.enum(["member", "guest"]).optional() }) },
    responses: {
      200: { description: "异常访问", content: json(Page(LimitHit)) },
      400: errorResponse("分页或筛选的格式有误"),
      401: errorResponse("未登录"),
      403: errorResponse("不是管理员"),
    },
  }),
  async (c) => {
    const viewer = authorize(c, "admin");
    const { items, ...page } = await listHits(c.req.valid("query"));
    return c.json(
      {
        ...page,
        items: items.map(({ user, ...hit }) => ({
          ...hit,
          user: user && {
            id: user.id,
            display_name: user.display_name,
            avatar_url: user.avatar_url,
            url: `${env.MOUSEHOLE_URL}/u/${user.mousehole_id}`,
          },
          ip: can(viewer, "owner") ? hit.ip : (hit.ip?.replace(/[^.:]+$/, "*") ?? null),
          first_at: unix(hit.first_at),
          last_at: unix(hit.last_at),
        })),
      },
      200,
    );
  },
);
