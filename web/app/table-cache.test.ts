import { afterEach, expect, test, vi } from "vitest";
import { keptTable } from "./table-cache.ts";

afterEach(() => vi.unstubAllGlobals());

const MINUTE = 60_000;

function answering(total: number) {
  vi.stubGlobal("fetch", async (input: string) =>
    Response.json(
      input.includes("/me/")
        ? { programs: [], applications: [] }
        : { programs: [total], expected: [] },
    ),
  );
}

test("the table is asked for again after a while, and stays as it was while that can't get through", async () => {
  answering(1);
  const first = await keptTable("2028", 0);
  answering(2);
  expect(await keptTable("2028", 4 * MINUTE)).toBe(first);

  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
  expect(await keptTable("2028", 6 * MINUTE)).toBe(first);
  vi.stubGlobal("fetch", async () => new Response("<h1>502 Bad Gateway</h1>", { status: 502 }));
  expect(await keptTable("2028", 6 * MINUTE)).toBe(first);
  const refusal = { error: { code: "rate_limited", message: "访问过于频繁" } };
  vi.stubGlobal("fetch", async () => Response.json(refusal, { status: 429 }));
  await expect(keptTable("2028", 6 * MINUTE)).rejects.toMatchObject({ data: "访问过于频繁" });
  // Another cohort's isn't there to fall back on.
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
  await expect(keptTable("2027", 6 * MINUTE)).rejects.toThrow("Failed to fetch");

  answering(2);
  expect((await keptTable("2028", 7 * MINUTE)).table.programs).toEqual([2]);
});
