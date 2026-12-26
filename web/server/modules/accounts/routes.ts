import { createRoute, z } from "@hono/zod-openapi";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { can } from "../../platform/access.ts";
import { env } from "../../platform/env.ts";
import { AppError } from "../../platform/errors.ts";
import {
  authorize,
  bearerToken,
  clientIp,
  createRouter,
  errorResponse,
  Int,
  json,
  unix,
  UnixSeconds,
  type AppEnv,
} from "../../platform/http.ts";
import { log } from "../../platform/log.ts";
import { newToken } from "../../platform/tokens.ts";
import { count, countDay, countVisit, countWrite } from "./limits.ts";
import { authorizeUrl, exchangeCode, fetchProfile } from "./mousehole.ts";
import {
  endSession,
  login,
  profileOf,
  resolveApiToken,
  resolveSession,
  SESSION_TTL_MS,
  setNotifies,
} from "./service.ts";

// Prefixed: in development mousehole's `session` sits on the same localhost (api.md §2).
const SESSION_COOKIE = "mouseclock_session";
// What a login started here needs back when mousehole returns.
const LOGIN_COOKIE = "mouseclock_login";
// Set when a login starts and kept until the browser closes: the automatic login is tried once.
const TRIED_COOKIE = "mouseclock_login_tried";
const LOGIN_TTL_S = 600;
const secure = new URL(env.PUBLIC_URL).protocol === "https:";

function setSessionCookie(c: Context, token: string) {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure,
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_TTL_MS / 1000,
  });
}

function markTried(c: Context) {
  setCookie(c, TRIED_COOKIE, "1", { httpOnly: true, secure, sameSite: "Lax", path: "/" });
}

// Only paths on this site, so a link to /login can't send people elsewhere afterwards.
function localPath(next: string | undefined) {
  const url = new URL(next ?? "/", env.PUBLIC_URL);
  return url.origin === env.PUBLIC_URL ? url.pathname + url.search : "/";
}

function startLogin(c: Context, next: string, silent: boolean) {
  const state = newToken();
  const verifier = newToken();
  setCookie(c, LOGIN_COOKIE, new URLSearchParams({ state, verifier, next }).toString(), {
    httpOnly: true,
    secure,
    sameSite: "Lax",
    path: "/login",
    maxAge: LOGIN_TTL_S,
  });
  markTried(c);
  return c.redirect(authorizeUrl(state, verifier, silent));
}

const LoginCookie = z.object({ state: z.string(), verifier: z.string(), next: z.string() });

export type Visitor = AppEnv["Variables"];

// A page's loaders call the API in-process (app/api.server.ts) as the visitor the page request
// was already found to be, which spares each call looking the session up again. Kept out of the
// headers, which anyone could send.
const visitors = new WeakMap<Request, Visitor>();

export function asVisitor(request: Request, visitor: Visitor) {
  visitors.set(request, visitor);
  return request;
}

function setVisitor(c: Context<AppEnv>, visitor: Visitor) {
  c.set("viewer", visitor.viewer);
  c.set("sessionId", visitor.sessionId);
  c.set("token", visitor.token);
}

// Who a request came from, for the log of the proxy in front, which takes it out of the response
// (design §15). Outside `authenticate`, as it also goes on what that turns down.
export const tellProxy = createMiddleware<AppEnv>(async (c, next) => {
  await next();
  const { viewer, sessionId, token } = c.var;
  if (!viewer) return;
  const by = token ? `token ${token.id}` : `session ${sessionId}`;
  c.res.headers.set("X-Viewer", `user ${viewer.id} ${by}`);
});

// Runs for every request, pages included.
export const authenticate = createMiddleware<AppEnv>(async (c, next) => {
  const known = visitors.get(c.req.raw);
  if (known) {
    setVisitor(c, known);
    // A page's action calling the API: its form shows the error. An Agent's calls inside MCP are
    // counted there.
    if (known.viewer && !known.token) countWrite(c, known.viewer.id);
    return next();
  }
  // A request with a bearer token skips the Origin check (app.ts), so its cookie can't speak for
  // it: it is only who its personal token says, and a token that says no one is turned down rather
  // than taken for a guest. A crawler's token isn't a personal one; its own routes check it.
  const bearer = bearerToken(c);
  if (bearer) {
    const found = await resolveApiToken(bearer);
    setVisitor(c, {
      viewer: found?.viewer ?? null,
      sessionId: null,
      token: found && { id: found.id, scope: found.scope },
    });
    if (found) {
      count(c, "agent", found.viewer.id);
      countDay(c, `user ${found.viewer.id}`);
    } else if (!c.req.path.startsWith("/api/v1/crawler/")) {
      throw new AppError(401, "invalid_token", "令牌无效、已作废或因长期未使用而失效");
    }
    return next();
  }
  const token = getCookie(c, SESSION_COOKIE);
  const found = token ? await resolveSession(token) : null;
  setVisitor(c, { viewer: found?.viewer ?? null, sessionId: found?.id ?? null, token: null });
  countVisit(c);
  await next();

  // Written after next(): React Router returns its own Response, which drops headers set before.
  // Login and logout write this cookie themselves, and they win.
  if (!token || c.res.headers.getSetCookie().some((v) => v.startsWith(`${SESSION_COOKIE}=`)))
    return;
  if (!found) deleteCookie(c, SESSION_COOKIE, { path: "/" });
  else if (found.renewed) setSessionCookie(c, token);
});

// Design §6.1: a browser opening a page without a session goes by mousehole once, and comes
// back logged in if it is logged in there. Only page loads a browser makes say they are one
// (Fetch Metadata), so search engines and scripts aren't sent round. Nor is one going from page to
// page here that has yet to try: it keeps no cookies, as crawlers don't, and would go round for
// every page.
export const autoLogin = createMiddleware<AppEnv>(async (c, next) => {
  if (
    c.var.viewer ||
    getCookie(c, TRIED_COOKIE) ||
    c.req.method !== "GET" ||
    c.req.header("sec-fetch-mode") !== "navigate" ||
    c.req.header("sec-fetch-dest") !== "document" ||
    c.req.header("referer")?.startsWith(`${env.PUBLIC_URL}/`) ||
    c.req.path.startsWith("/api/") ||
    c.req.path === "/mcp" ||
    c.req.path.startsWith("/login")
  ) {
    return next();
  }
  return startLogin(c, c.req.path + new URL(c.req.url).search, true);
});

// The OAuth round trip of api.md §2; pages, not API.
export const loginRoutes = new Hono<AppEnv>()
  .get("/login", (c) => startLogin(c, localPath(c.req.query("next")), false))
  .get("/login/callback", async (c) => {
    const saved = LoginCookie.safeParse(
      Object.fromEntries(new URLSearchParams(getCookie(c, LOGIN_COOKIE))),
    );
    deleteCookie(c, LOGIN_COOKIE, { path: "/login" });
    // A stale or forged answer, or one from another server (RFC 9207): the visitor stays a guest.
    if (
      !saved.success ||
      c.req.query("state") !== saved.data.state ||
      c.req.query("iss") !== env.MOUSEHOLE_URL
    ) {
      return c.redirect("/");
    }
    const next = localPath(saved.data.next);
    const code = c.req.query("code");
    if (code === undefined) {
      const error = c.req.query("error");
      // login_required is someone not logged in to mousehole; anything else is worth a look.
      if (error !== "login_required") log("warn", "Mousehole turned a login down", { error });
      return c.redirect(next);
    }
    const token = await exchangeCode(code, saved.data.verifier);
    const profile = await fetchProfile(token);
    if (!profile) throw new Error("Mousehole refused the token it had just issued");
    const session = await login(profile, token, {
      ip: clientIp(c),
      userAgent: c.req.header("user-agent") ?? "",
    });
    setSessionCookie(c, session);
    return c.redirect(next);
  });

const Me = z
  .object({
    id: Int,
    display_name: z.string(),
    avatar_url: z.string().nullable(),
    level: Int,
    role: z.string(),
    frozen: z.boolean(),
    muted: z.boolean(),
    muted_until: UnixSeconds.nullable().openapi({ description: "没禁言或永久禁言为 null" }),
    unseen_messages: Int.openapi({ description: "没看过的消息条数，顶栏的铃铛用" }),
    waiting_reviews: Int.openapi({
      description: "审核页有几条在等，导航用，管理员的算上争议；不能审核的为 0",
    }),
    can: z
      .object({ edit: z.boolean(), admin: z.boolean(), owner: z.boolean() })
      .openapi({ description: "按总体设计 §6.2 算好的权限，页面据此显示按钮" }),
  })
  .openapi("Me");

export const accountsRoutes = createRouter()
  .openapi(
    createRoute({
      method: "get",
      path: "/me",
      summary: "自己的资料",
      responses: {
        200: { description: "自己的资料", content: { "application/json": { schema: Me } } },
        401: errorResponse("未登录"),
      },
    }),
    async (c) => {
      const viewer = c.var.viewer;
      if (!viewer) throw new AppError(401, "login_required", "请先登录");
      const { muted_until, waiting_reviews, open_disputes, ...profile } = await profileOf(
        viewer.id,
      );
      return c.json(
        {
          id: viewer.id,
          ...profile,
          muted: viewer.muted,
          muted_until: viewer.muted && muted_until ? unix(muted_until) : null,
          waiting_reviews:
            (can(viewer, "edit") ? waiting_reviews : 0) +
            (can(viewer, "admin") ? open_disputes : 0),
          can: {
            edit: can(viewer, "edit"),
            admin: can(viewer, "admin"),
            owner: can(viewer, "owner"),
          },
        },
        200,
      );
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/me/phone",
      summary: "这台手机弹不弹通知",
      description:
        "鼠兜用，记在当前会话上（总体设计 §11.6）。为 true 时，消息的邮件先等 10 分钟，手机说弹过了（POST /messages/shown）就不发。",
      request: {
        body: { required: true, content: json(z.strictObject({ notifies: z.boolean() })) },
      },
      responses: {
        204: { description: "已记下" },
        400: errorResponse("请求格式有误"),
        401: errorResponse("未登录"),
        403: errorResponse("账号已冻结"),
      },
    }),
    async (c) => {
      authorize(c, "read");
      if (c.var.sessionId !== null)
        await setNotifies(c.var.sessionId, c.req.valid("json").notifies);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/auth/logout",
      summary: "退出鼠钟；鼠洞的登录不受影响",
      responses: { 204: { description: "已退出" } },
    }),
    async (c) => {
      if (c.var.sessionId !== null) await endSession(c.var.sessionId);
      deleteCookie(c, SESSION_COOKIE, { path: "/" });
      // Otherwise the next page would log them straight back in through mousehole.
      markTried(c);
      return c.body(null, 204);
    },
  );
