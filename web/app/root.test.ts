import { hc } from "hono/client";
import { RouterContextProvider } from "react-router";
import { expect, test } from "vitest";
import type { ApiType } from "../server/app.ts";
import { apiContext } from "./api.server.ts";
import { loader } from "./root.tsx";

// The root's loader with /me answering so.
function load(status: number, body: unknown) {
  const context = new RouterContextProvider();
  context.set(
    apiContext,
    hc<ApiType>("http://localhost/api/v1", {
      fetch: async () => Response.json(body, { status }),
    }),
  );
  return loader({
    context,
    request: new Request("http://localhost/"),
    url: new URL("http://localhost/"),
    pattern: "/",
    params: {},
  });
}

test("a guest's pages are a guest's, and a failure to read oneself is no logging out", async () => {
  expect(await load(401, { error: { code: "login_required", message: "请先登录" } })).toEqual({
    me: null,
  });
  await expect(
    load(500, { error: { code: "internal_error", message: "服务器出现错误，请稍后重试" } }),
  ).rejects.toMatchObject({ data: "服务器出现错误，请稍后重试", init: { status: 500 } });
});
