import { createRoute, z } from "@hono/zod-openapi";
import {
  authorize,
  createRouter,
  errorResponse,
  IdParam,
  Int,
  json,
  Page,
  unix,
} from "../../platform/http.ts";
import { createProbe, getProbe } from "./probes.ts";
import {
  ProbeInput,
  RunSummary,
  Source,
  SourceDetail,
  SourceInput,
  SourcePatch,
  SourceProbe,
  SourceQuery,
} from "./schemas.ts";
import { createSource, getSource, latestRuns, listSources, updateSource } from "./sources.ts";

const errors = {
  400: errorResponse("请求格式有误"),
  401: errorResponse("没有登录"),
  403: errorResponse("只有管理员能操作"),
  404: errorResponse("学院或来源不存在"),
  409: errorResponse("网址重复"),
};

export const sourceRoutes = createRouter()
  .openapi(
    createRoute({
      method: "get",
      path: "/admin/sources",
      summary: "管理来源清单",
      request: { query: SourceQuery },
      responses: {
        200: {
          description: "来源及最近抓取摘要",
          content: json(Page(Source.extend({ last_run: RunSummary.nullable() }))),
        },
        ...errors,
      },
    }),
    async (c) => {
      authorize(c, "admin");
      const page = await listSources(c.req.valid("query"));
      const runs = await latestRuns(page.items.map((s) => s.id));
      return c.json(
        {
          ...page,
          items: page.items.map((s) => ({
            ...s,
            crawled_at: s.crawled_at ? unix(s.crawled_at) : null,
            last_run: runs.find((r) => r.source_id === s.id) ?? null,
          })),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/admin/sources/{id}",
      summary: "来源配置详情",
      request: { params: IdParam },
      responses: { 200: { description: "来源详情", content: json(SourceDetail) }, ...errors },
    }),
    async (c) => {
      authorize(c, "admin");
      const source = await getSource(c.req.valid("param").id);
      return c.json(
        { ...source, crawled_at: source.crawled_at ? unix(source.crawled_at) : null },
        200,
      );
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/admin/sources",
      summary: "接入来源",
      request: { body: { required: true, content: json(SourceInput) } },
      responses: { 201: { description: "已接入", content: json(SourceDetail) }, ...errors },
    }),
    async (c) => {
      const id = await createSource(
        { user_id: authorize(c, "admin").id, via: "web" },
        c.req.valid("json"),
      );
      const source = await getSource(id);
      return c.json(
        { ...source, crawled_at: source.crawled_at ? unix(source.crawled_at) : null },
        201,
      );
    },
  )
  .openapi(
    createRoute({
      method: "patch",
      path: "/admin/sources/{id}",
      summary: "修改来源、暂停或恢复抓取",
      request: { params: IdParam, body: { required: true, content: json(SourcePatch) } },
      responses: { 200: { description: "已修改", content: json(SourceDetail) }, ...errors },
    }),
    async (c) => {
      const id = await updateSource(
        { user_id: authorize(c, "admin").id, via: "web" },
        c.req.valid("param").id,
        c.req.valid("json"),
      );
      const source = await getSource(id);
      return c.json(
        { ...source, crawled_at: source.crawled_at ? unix(source.crawled_at) : null },
        200,
      );
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/admin/source-probes",
      summary: "发起试抓",
      description: "抓取节点下一次领活时领到它，交回抓到的条目和生成的配置（总体设计 §7.2）。",
      request: { body: { required: true, content: json(ProbeInput) } },
      responses: {
        201: { description: "已发起", content: json(z.object({ id: Int })) },
        400: errors[400],
        401: errors[401],
        403: errors[403],
      },
    }),
    async (c) => {
      const id = await createProbe(
        { user_id: authorize(c, "admin").id, via: "web" },
        c.req.valid("json"),
      );
      return c.json({ id }, 201);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/admin/source-probes/{id}",
      summary: "试抓的结果",
      request: { params: IdParam },
      responses: {
        200: { description: "试抓", content: json(SourceProbe) },
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errorResponse("试抓不存在"),
      },
    }),
    async (c) => {
      authorize(c, "admin");
      return c.json(await getProbe(c.req.valid("param").id), 200);
    },
  );
