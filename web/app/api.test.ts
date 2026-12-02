import { hc, type InferResponseType } from "hono/client";
import { expect, test } from "vitest";
import type { ApiType } from "../server/app.ts";
import { readApi, readIfMember } from "./api.ts";

type Api = ReturnType<typeof hc<ApiType>>;
type Me = InferResponseType<Api["me"]["$get"], 200>;

// The API's answer to /me, whatever was asked.
function answering(status: number, body: unknown) {
  return hc<ApiType>("http://localhost/api/v1", {
    fetch: async () => Response.json(body, { status }),
  });
}

const failure = (status: number, code: string, message: string) =>
  answering(status, { error: { code, message } }).me.$get();

test("only guests and frozen accounts go without what members read", async () => {
  const me = { id: 1, display_name: "测试成员" };
  expect(await readIfMember<Me>(await answering(200, me).me.$get())).toEqual(me);
  expect(await readIfMember<Me>(await failure(401, "login_required", "请先登录"))).toBeNull();
  expect(await readIfMember<Me>(await failure(403, "member_frozen", "账号已冻结"))).toBeNull();
});

test("any other failure reaches the page with the API's status and message", async () => {
  for (const [status, code, message] of [
    [403, "muted", "禁言中"],
    [500, "internal_error", "服务器出现错误，请稍后重试"],
  ] as const) {
    const thrown = { data: message, init: { status } };
    await expect(readIfMember<Me>(await failure(status, code, message))).rejects.toMatchObject(
      thrown,
    );
    await expect(readApi<Me>(await failure(status, code, message))).rejects.toMatchObject(thrown);
  }
  await expect(readApi<Me>(await failure(401, "login_required", "请先登录"))).rejects.toMatchObject(
    {
      data: "请先登录",
      init: { status: 401 },
    },
  );
});
