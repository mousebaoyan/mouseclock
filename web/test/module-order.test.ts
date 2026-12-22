import { glob, readFile } from "node:fs/promises";
import { expect, test } from "vitest";

// A module uses only those above it in the table of docs/development.md §1, and what the modules
// stand on uses none of them.
test("modules depend one way, in the order the docs list them", async () => {
  const docs = await readFile("../docs/development.md", "utf8");
  const table = docs.slice(docs.indexOf("| 网站 |"), docs.indexOf("| 抓取节点 |"));
  const order = [...table.matchAll(/\| `(\w+)` \|/g)].map((row) => row[1]);
  const modules = await Array.fromAsync(glob("server/modules/*"));
  expect(order.toSorted()).toEqual(modules.map((path) => path.slice(15)).toSorted());

  const wrong = [];
  for await (const file of glob("server/{modules/*,platform}/**/*.{ts,tsx}", {
    exclude: (name) => name.endsWith(".test.ts"),
  })) {
    const rank = order.indexOf(/^server\/modules\/(\w+)/.exec(file)?.[1] ?? "");
    for (const [, used] of (await readFile(file, "utf8")).matchAll(
      /\b(?:from|import)[\s(]+"(?:\.\.\/)+(?:modules\/)?(\w+)\//g,
    )) {
      if (order.indexOf(used) > rank) wrong.push(`${file} uses ${used}`);
    }
  }
  expect(wrong).toEqual([]);
});
