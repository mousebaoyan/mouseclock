import { request, type IncomingMessage } from "node:http";
import { text } from "node:stream/consumers";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, beforeAll, expect, test } from "vitest";
import { handleError, limitBody } from "./http.ts";

const app = new Hono()
  .use(limitBody(10, "太大"))
  .all("/", async (c) => c.text(`${c.req.method} ${await c.req.text()}`))
  .onError(handleError);

// On a real server, as `app.request` hands over a plain Request, which Node's server doesn't. It
// leaves the global Request alone, as react-router-hono-server has it.
let server: ReturnType<typeof serve>;
let port: number;
beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, overrideGlobalObjects: false }, (info) => {
      port = info.port;
      resolve();
    });
  });
});
afterAll(() => {
  server.close();
});

// Node's own client, as fetch states a length by itself.
async function send(method: string, headers: Record<string, string>, ...chunks: string[]) {
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({ port, method, headers }, resolve).on("error", reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
  return [res.statusCode, await text(res)];
}

test("a request that doesn't state its length is served, and still held to the limit", async () => {
  expect(await send("DELETE", {})).toEqual([200, "DELETE "]);
  const chunked = { "transfer-encoding": "chunked" };
  expect(await send("POST", chunked, "12345", "67890")).toEqual([200, "POST 1234567890"]);
  expect((await send("POST", chunked, "12345", "678901"))[0]).toBe(413);
});

test("a request that states its length is served up to the limit", async () => {
  const body = "1234567890";
  expect(await send("POST", { "content-length": "10" }, body)).toEqual([200, `POST ${body}`]);
  expect((await send("POST", { "content-length": "11" }, `${body}1`))[0]).toBe(413);
});
