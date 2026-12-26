import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { sql } from "kysely";
import { jsonObjectFrom } from "kysely/helpers/postgres";
import { db, pageOf } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { clientIp, type AppEnv } from "../../platform/http.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 3600_000;

// The limits someone can go past; `busy` turns no one down, and only singles out a day with far
// more requests than people make.
export const RULES = [
  "guest",
  "guests",
  "login",
  "member",
  "write",
  "agent",
  "export",
  "files",
  "busy",
] as const;
export type Rule = (typeof RULES)[number];

type Limit = { most: number; per: number; says: string };

function limit(most: number, per: number, says: (most: number) => string): Limit {
  return { most, per, says: says(most) };
}

export const AGENT_REQUESTS_PER_MINUTE = 60;

// How much is taken in a minute or a day (api.md §1), and what is said past it: well above what
// people were seen to do (design §15).
const LIMITS: Record<Exclude<Rule, "busy">, Limit> = {
  // One address not logged in.
  guest: limit(120, MINUTE_MS, (most) => `未登录时每分钟最多访问 ${most} 次，请稍后重试`),
  // All of them together: a crawler can come from thousands of addresses, each asking once.
  guests: limit(1200, MINUTE_MS, () => "当前访问量过大，请登录后访问，或稍后重试"),
  // One address going through logins, each of which asks mousehole.
  login: limit(120, MINUTE_MS, () => "登录过于频繁，请稍后重试"),
  // One member, on all their devices.
  member: limit(240, MINUTE_MS, (most) => `每分钟最多访问 ${most} 次，请稍后重试`),
  write: limit(30, MINUTE_MS, (most) => `每分钟最多提交 ${most} 次，请稍后重试`),
  agent: limit(
    AGENT_REQUESTS_PER_MINUTE,
    MINUTE_MS,
    (most) => `通过令牌每人每分钟最多请求 ${most} 次，请稍后重试`,
  ),
  export: limit(10, MINUTE_MS, (most) => `每分钟最多下载 ${most} 次，请稍后重试`),
  files: limit(
    100,
    DAY_MS,
    (most) => `一天内最多下载 ${most} 个附件，较大的按每 1 MB 一个计算，请明天再试`,
  ),
};

// Counted in memory, as the site is one process, by whole minutes and days that each start afresh;
// a restart forgets them.
type Window = { start: number; counts: Map<string, number> };
const windows = new Map<number, Window>();

function windowOf(per: number) {
  const start = Math.floor(Date.now() / per) * per;
  const open = windows.get(per);
  if (open?.start === start) return open;
  const window: Window = { start, counts: new Map() };
  windows.set(per, window);
  return window;
}

// Counts what a request takes, and turns it down past the limit.
export function count(
  c: Context<AppEnv>,
  rule: keyof typeof LIMITS,
  who: string | number,
  units = 1,
) {
  const { most, per, says } = LIMITS[rule];
  const { start, counts } = windowOf(per);
  const key = `${rule}:${who}`;
  const used = (counts.get(key) ?? 0) + units;
  if (used <= most) {
    counts.set(key, used);
    return;
  }
  note(c, rule, 1);
  const retryAfter = String(Math.ceil((start + per - Date.now()) / 1000));
  if (c.req.path.startsWith("/api/") || c.req.path === "/mcp") {
    c.header("Retry-After", retryAfter);
    throw new AppError(429, "rate_limited", says);
  }
  // A page's data gets the words, which the page's error shows. A guest opening a page may be held
  // back by the others, so the words come with the way to log in.
  const opening = c.req.header("accept")?.includes("text/html");
  const headers = { "Retry-After": retryAfter };
  const res =
    opening && (rule === "guest" || rule === "guests")
      ? c.html(loginPage(says, c.req.url), 429, headers)
      : c.text(says, 429, headers);
  throw new HTTPException(429, { res });
}

function loginPage(says: string, url: string) {
  const { pathname, search } = new URL(url);
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>访问过于频繁</title>
<p>${says}</p>
<p><a href="/login?next=${encodeURIComponent(pathname + search)}">登录</a></p>
</html>
`;
}

// Emblems aren't counted: a page of cards loads a score of them at once, each kept for good after.
// Nor is logging out, which someone stopped there would believe they had.
const UNCOUNTED = /^\/api\/v1\/schools\/\d+\/logo$|^(\/api\/v1\/auth)?\/logout$/;
const LOGIN = /^\/login(\/callback)?$/;

// A request by a browser, once it is known whose. A page's loaders calling the API in-process
// count once, with the page.
export function countVisit(c: Context<AppEnv>) {
  const { path } = c.req;
  const { viewer } = c.var;
  const ip = String(clientIp(c));
  if (LOGIN.test(path)) return count(c, "login", ip);
  if (UNCOUNTED.test(path)) return;
  // Frozen accounts count as guests (design §6.2).
  if (viewer && !viewer.frozen) {
    count(c, "member", viewer.id);
    countWrite(c, viewer.id);
    countDay(c, `user ${viewer.id}`);
  } else {
    count(c, "guest", ip);
    count(c, "guests", "all");
    countDay(c, ip);
  }
}

// A member's writes through the API, made by the browser or by a page's action.
export function countWrite(c: Context<AppEnv>, userId: number) {
  const { path, method } = c.req;
  if (
    path.startsWith("/api/") &&
    path !== "/api/v1/auth/logout" &&
    method !== "GET" &&
    method !== "HEAD"
  ) {
    count(c, "write", userId);
  }
}

const BUSY_DAY = 1000;
// Past so many addresses the day's count takes no more, or a crawler with ever new ones would
// fill the memory.
const MOST_COUNTED = 50_000;

export function countDay(c: Context<AppEnv>, who: string) {
  const { counts } = windowOf(DAY_MS);
  const key = `busy:${who}`;
  const before = counts.get(key) ?? 0;
  if (before === 0 && counts.size >= MOST_COUNTED) return;
  counts.set(key, before + 1);
  if (before === BUSY_DAY) note(c, "busy", before + 1);
  else if (before > BUSY_DAY) note(c, "busy", 1);
}

// Who went past a limit, for admins to look into (design §15): added up here, and to the day's
// record each minute, so a flood of requests is one write.
type Hit = {
  rule: Rule;
  user_id: number | null;
  ip: string | null;
  user_agent: string | null;
  path: string | null;
  times: number;
  first_at: Date;
  last_at: Date;
};
const hits = new Map<string, Hit>();

function note(c: Context<AppEnv>, rule: Rule, times: number) {
  // All guests together are no one in particular.
  const someone = rule !== "guests";
  const user_id = someone ? (c.var.viewer?.id ?? null) : null;
  const ip = someone ? clientIp(c) : null;
  // One for a member wherever they are, or ever new addresses would make ever more.
  const key = `${rule}:${user_id === null ? ip : `user ${user_id}`}`;
  const hit = hits.get(key);
  const now = new Date();
  hits.set(key, {
    rule,
    user_id,
    ip,
    user_agent: someone ? (c.req.header("user-agent") ?? "").slice(0, 300) : null,
    // As it was asked for: c.req.path is decoded, and may hold what PostgreSQL can't.
    path: someone ? `${c.req.method} ${new URL(c.req.url).pathname}`.slice(0, 200) : null,
    times: (hit?.times ?? 0) + times,
    first_at: hit?.first_at ?? now,
    last_at: now,
  });
}

export async function recordHits() {
  const rows = [...hits.values()];
  hits.clear();
  if (rows.length === 0) return;
  await db
    .insertInto("limit_hits")
    .values(
      rows.map((row) => ({
        ...row,
        day: sql<string>`(${row.first_at}::timestamptz at time zone 'Asia/Shanghai')::date`,
      })),
    )
    .onConflict((oc) =>
      // The index limit_hits_who.
      oc
        .expression(sql`day, rule, user_id, (case when user_id is null then ip end)`)
        .doUpdateSet((eb) => ({
          times: eb("limit_hits.times", "+", eb.ref("excluded.times")),
          ip: eb.ref("excluded.ip"),
          user_agent: eb.ref("excluded.user_agent"),
          path: eb.ref("excluded.path"),
          last_at: eb.ref("excluded.last_at"),
        })),
    )
    .execute();
}

const KEPT_DAYS = 180;

export async function clearOldHits() {
  await db
    .deleteFrom("limit_hits")
    .where("last_at", "<", new Date(Date.now() - KEPT_DAYS * DAY_MS))
    .execute();
}

export async function listHits({
  who,
  ...page
}: {
  who?: "member" | "guest";
  page: number;
  per_page: number;
}) {
  // Unaliased, as pageOf takes the tables by name.
  let query = db
    .selectFrom("limit_hits")
    .select(["id", "ip", "user_agent", "path", "times", "first_at", "last_at"])
    .select((eb) => [
      sql<Rule>`rule`.as("rule"),
      jsonObjectFrom(
        eb
          .selectFrom("users")
          .select(["users.id", "users.mousehole_id", "users.display_name", "users.avatar_url"])
          .whereRef("users.id", "=", "limit_hits.user_id"),
      ).as("user"),
    ])
    .orderBy("last_at", "desc")
    .orderBy("id", "desc");
  if (who) query = query.where("user_id", who === "member" ? "is not" : "is", null);
  return pageOf(query, page);
}

// Each test starts with nothing counted, so a test file's requests don't add up across its tests.
export function forgetRequests() {
  windows.clear();
  hits.clear();
}
