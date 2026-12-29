import { use } from "react";
import {
  isRouteErrorResponse,
  Link,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useLocation,
  useNavigation,
  type ShouldRevalidateFunctionArgs,
  useRouteLoaderData,
} from "react-router";
import type { Route } from "./+types/root.ts";
import type { InferResponseType } from "hono/client";
import { readIfMember } from "./api.ts";
import { apiContext, type createApi } from "./api.server.ts";
import { useLeftAt } from "./left-at.ts";
import { Nonce } from "./nonce.ts";
import { keepPage, useRouterForKeepPage } from "./unreached.ts";
import { SiteHeader } from "~/components/site-header";
import { Button, buttonVariants } from "~/components/ui/button";
import { Toaster } from "~/components/ui/toast";
import { MAIN_SITE } from "../server/platform/site.ts";
import "./app.css";

// Runs before first paint so the page never flashes the wrong theme, or in the phone app the site's
// own bars (design §11.6). Same key as mousehole and the main site. Storage can be refused, as with
// blocked site data; the system's choice holds then.
const themeScript = `if(/\\bMousepocket\\//.test(navigator.userAgent))document.documentElement.dataset.app="";let t;try{t=localStorage.getItem("theme")}catch{}document.documentElement.dataset.theme=t||(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light")`;

type Me = InferResponseType<ReturnType<typeof createApi>["me"]["$get"], 200>;

// Only guests go without; a frozen account has its profile, and a failure shows as one rather
// than as being logged out.
export async function loader({ context }: Route.LoaderArgs) {
  return { me: await readIfMember<Me>(await context.get(apiContext).me.$get()) };
}

export const clientMiddleware: Route.ClientMiddlewareFunction[] = [keepPage];

// Changing only the address's query, such as the table's filters and pages, doesn't ask for /me
// again; going to another page, opening the same address again or sending a form does, as
// mousehole's changes reach us hourly.
export function shouldRevalidate({
  currentUrl,
  nextUrl,
  formMethod,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  const queryOnly =
    formMethod === undefined &&
    currentUrl.pathname === nextUrl.pathname &&
    currentUrl.search !== nextUrl.search;
  return !queryOnly && defaultShouldRevalidate;
}

export function Layout({ children }: { children: React.ReactNode }) {
  // Missing when the page failed before the root loader ran.
  const me = useRouteLoaderData<typeof loader>("root")?.me ?? null;
  const nonce = use(Nonce);
  useRouterForKeepPage();
  return (
    // themeScript sets data-theme and data-app before hydration; this only silences those.
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="theme-color" content="#fff8f6" media="(prefers-color-scheme: light)" />
        <meta name="theme-color" content="#1a110e" media="(prefers-color-scheme: dark)" />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: themeScript }} />
        <Meta />
        <Links />
      </head>
      {/* Room at the foot for the phones' bottom bar (components/site-header.tsx). */}
      <body className="max-lg:pb-16">
        <SiteHeader me={me} />
        {children}
        <Toaster />
        <ScrollRestoration nonce={nonce} />
        <Scripts nonce={nonce} />
      </body>
    </html>
  );
}

export default function App() {
  const loading = useNavigation().state === "loading";
  const { pathname } = useLocation();
  return (
    <>
      {loading && <div aria-hidden="true" className="nav-progress" />}
      {/* Each address gets its page afresh, as one program's form isn't the next one's. */}
      <Outlet key={pathname} />
    </>
  );
}

const TITLES: Partial<Record<number, string>> = {
  401: "请先登录",
  403: "无访问权限",
  404: "页面不存在",
  429: "访问过于频繁",
  503: "无法打开页面",
};

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  const response = isRouteErrorResponse(error) ? error : null;
  const status = response?.status;
  const me = useRouteLoaderData<typeof loader>("root")?.me ?? null;
  const { pathname, search } = useLocation();
  const title = (status && TITLES[status]) ?? "页面出错";
  // A 404's data is the router's own English; others carry what a loader threw for people.
  const detail =
    status === 404
      ? "链接有误，或内容已被删除"
      : status === 401
        ? "此页面仅限鼠群成员访问，请使用鼠洞账号登录。如未加入鼠群，请先加群"
        : typeof response?.data === "string"
          ? response.data
          : "页面加载失败，请稍后重试";
  // Guests are led to log in, as the ones held back for asking too often may; people not in the
  // group yet, and frozen accounts, to join it.
  const login = status === 401 || (status === 429 && !me);
  const join = status === 401 || (status === 403 && me?.frozen === true);
  const leftAt = useLeftAt(true);
  return (
    <main className="mx-auto flex max-w-xl flex-col items-center px-4 py-20 text-center">
      <title>{title}</title>
      {/* A page that never came has no status of its own (unreached.ts). */}
      {response && status !== 503 && (
        <p className="text-5xl font-semibold tracking-tight text-subtle-foreground tabular-nums">
          {response.status}
        </p>
      )}
      <h1 className="mt-3 text-xl font-semibold">{title}</h1>
      <p className="mt-2 text-sm text-muted-foreground">{detail}</p>
      <div className="mt-6 flex flex-wrap justify-center gap-2">
        {status === 503 && <Button onClick={() => location.reload()}>重新加载</Button>}
        {login && (
          <a
            href={`/login?next=${encodeURIComponent(pathname + search)}`}
            className={buttonVariants()}
          >
            登录
          </a>
        )}
        {join && (
          <a href={`${MAIN_SITE}/join`} className={buttonVariants({ variant: "outline" })}>
            加入鼠群
          </a>
        )}
        <Link to={leftAt("/")} className={buttonVariants({ variant: "outline" })}>
          返回项目总表
        </Link>
      </div>
    </main>
  );
}
