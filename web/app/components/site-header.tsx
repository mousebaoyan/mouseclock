import { useState, type CSSProperties, type PointerEvent } from "react";
import { isRouteErrorResponse, Link, NavLink, useLocation, useRouteError } from "react-router";
import { cn } from "cn";
import { Drawer, Dropdown, menuItem } from "~/components/disclosure";
import {
  Bell,
  CalendarClock,
  ChevronDown,
  LogIn,
  LogOut,
  Menu as MenuIcon,
  School,
  User,
  type LucideIcon,
} from "~/components/icons";
import { LogoMark } from "~/components/logo";
import { MembersOnly } from "~/components/members-only";
import { ThemeToggle } from "~/components/theme-toggle";
import { buttonVariants } from "~/components/ui/button";
import { UserAvatar } from "~/components/user-avatar";
import { useLeftAt, useRememberLeft } from "../left-at.ts";
import { MAIN_SITE, SITE_NAME } from "../../server/platform/site.ts";

type Me = {
  id: number;
  display_name: string;
  avatar_url: string | null;
  frozen: boolean;
  unseen_messages: number;
  waiting_reviews: number;
  can: { edit: boolean; admin: boolean; owner: boolean };
};

// With how many wait on it, such as the review page's items.
type NavPage = { to: string; label: string; waiting?: number };

// The pages a member can open, in the order the nav shows them. On phones the `first` and `mine`
// are also along the bottom.
function pagesFor(me: Me | null) {
  const first: (NavPage & { short: string; icon: LucideIcon })[] = [
    { to: "/", label: "项目总表", short: "项目", icon: CalendarClock },
    { to: "/colleges", label: "院校清单", short: "院校", icon: School },
  ];
  const rest: NavPage[] = [
    ...(me && !me.frozen
      ? [
          { to: "/requests", label: "求收录" },
          { to: "/crawl", label: "抓取看板" },
          { to: "/edits", label: "修改记录" },
        ]
      : []),
    ...(me?.can.edit ? [{ to: "/review", label: "审核", waiting: me.waiting_reviews }] : []),
  ];
  const admin = [
    ...(me?.can.admin
      ? [
          { to: "/admin/colleges", label: "院校管理" },
          { to: "/admin/sources", label: "来源管理" },
          { to: "/admin/tags", label: "学院标签" },
          { to: "/admin/users", label: "修改权限" },
          { to: "/admin/limits", label: "异常访问" },
        ]
      : []),
    ...(me?.can.owner ? [{ to: "/admin/settings", label: "系统设置" }] : []),
  ];
  // Reached from the account menu; on phones from the bottom bar and the drawer (design §10.2).
  const mine: NavPage[] = me && !me.frozen ? [{ to: "/me", label: "我的" }] : [];
  return { first, rest, admin, mine };
}

// Wide screens: the site's name and the group's site on the left, the pages in the middle and the
// account on the right. Phones have all the pages in a drawer from the left, as mousehole's, and
// the ones opened most in a bar along the bottom.
export function SiteHeader({ me }: { me: Me | null }) {
  const { pathname, search } = useLocation();
  const error = useRouteError();
  const loginNext = isRouteErrorResponse(error) && error.status === 404 ? "/" : pathname + search;
  const pages = pagesFor(me);
  useRememberLeft(error != null);
  const leftAt = useLeftAt(error != null);
  return (
    <>
      <header className="site-header sticky top-0 z-40 bg-background/90 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-4 px-4 sm:px-6 lg:grid lg:grid-cols-[1fr_auto_1fr]">
          <div className="flex items-center gap-1 justify-self-start">
            <NavDrawer pages={pages} leftAt={leftAt} />
            <Link
              to={leftAt("/")}
              className="touch-target flex items-center gap-2 text-lg leading-none font-semibold tracking-tight"
            >
              <LogoMark className="size-6" />
              {SITE_NAME}
            </Link>
            {/* Only the group's logo where the pages leave no room for its name. */}
            <a
              href={MAIN_SITE}
              aria-label="鼠群官网"
              className={buttonVariants({
                variant: "outline",
                size: "sm",
                className: "ml-3 px-1.5 max-lg:hidden xl:pr-3",
              })}
            >
              <img src="/mousebaoyan.webp" alt="" width={20} height={20} className="rounded-full" />
              <span className="max-xl:hidden">鼠群官网</span>
            </a>
          </div>
          <MainNav pages={pages} leftAt={leftAt} pathname={pathname} />
          <div className="flex items-center gap-1 justify-self-end">
            <ThemeToggle />
            {me && !me.frozen && <Messages unseen={me.unseen_messages} />}
            {me ? (
              <Account me={me} />
            ) : (
              // Who may log in, and how to join first, before going to mousehole.
              <MembersOnly
                next={loginNext}
                className={buttonVariants({ size: "sm", className: "max-lg:hidden" })}
              >
                登录
              </MembersOnly>
            )}
          </div>
        </div>
      </header>
      <BottomBar pages={pages} leftAt={leftAt} loginNext={me ? null : loginNext} />
    </>
  );
}

// The wide screens' pages. One wash behind them slides to the one under the pointer and fades
// once it leaves, rather than each page fading in and out on its own.
function MainNav({
  pages,
  leftAt,
  pathname,
}: {
  pages: ReturnType<typeof pagesFor>;
  leftAt: (to: string) => string;
  pathname: string;
}) {
  const [wash, setWash] = useState<{ box: CSSProperties; shown: boolean } | null>(null);
  function washUnder({ currentTarget: page }: PointerEvent<HTMLElement>) {
    setWash({
      box: {
        transform: `translate(${page.offsetLeft}px, ${page.offsetTop}px)`,
        width: page.offsetWidth,
        height: page.offsetHeight,
      },
      shown: true,
    });
  }
  const inAdmin = pages.admin.some((page) => pathname.startsWith(page.to));
  return (
    <nav
      aria-label="主导航"
      onPointerLeave={() => setWash(wash && { ...wash, shown: false })}
      className="relative flex items-center gap-1 max-lg:hidden"
    >
      {wash && (
        <span
          aria-hidden
          style={wash.box}
          className={cn(
            "absolute top-0 left-0 rounded-full bg-accent transition-[transform,width,opacity] duration-200 ease-out starting:opacity-0",
            !wash.shown && "opacity-0",
          )}
        />
      )}
      {[...pages.first, ...pages.rest].map((page) => (
        <NavLink
          key={page.to}
          to={leftAt(page.to)}
          end={page.to === "/"}
          onPointerEnter={washUnder}
          className={navLink}
        >
          {page.label}
          <Waiting count={page.waiting} />
        </NavLink>
      ))}
      {pages.admin.length > 0 && (
        <div onPointerEnter={washUnder} className="flex">
          <Dropdown
            label="管理"
            align="start"
            className="min-w-40"
            triggerClassName={cn(
              navLink({ isActive: inAdmin }),
              "gap-1 outline-none aria-expanded:text-foreground",
            )}
            trigger={
              <>
                管理
                <ChevronDown className="size-3.5" />
              </>
            }
          >
            {pages.admin.map((page) => (
              <Link
                key={page.to}
                to={leftAt(page.to)}
                className={cn(menuItem, pathname.startsWith(page.to) && "selected")}
              >
                {page.label}
              </Link>
            ))}
          </Dropdown>
        </div>
      )}
    </nav>
  );
}

function Waiting({ count }: { count: number | undefined }) {
  if (!count) return null;
  return (
    <span className="ml-1.5 min-w-4 rounded-full bg-primary-soft px-1.5 text-center text-[11px] leading-4.5 tabular-nums">
      {count}
      <span className="sr-only"> 条待处理</span>
    </span>
  );
}

function navLink({ isActive }: { isActive: boolean }) {
  return cn(
    "relative flex h-9 items-center rounded-full px-4 text-sm whitespace-nowrap",
    isActive ? "selected" : "text-muted-foreground hover:text-foreground",
  );
}

// The bell with how many messages are unseen (design §11.1).
function Messages({ unseen }: { unseen: number }) {
  return (
    <NavLink
      to="/messages"
      aria-label={unseen > 0 ? `消息，${unseen} 条未读` : "消息"}
      className={({ isActive }) =>
        buttonVariants({
          variant: "ghost",
          size: "icon",
          className: cn("relative", isActive && "selected"),
        })
      }
    >
      <Bell className="size-5" />
      {unseen > 0 && (
        <span className="absolute top-1 right-0.5 min-w-4 rounded-full bg-destructive px-1 text-center text-[10px] leading-4 font-medium text-destructive-foreground tabular-nums">
          {unseen > 99 ? "99+" : unseen}
        </span>
      )}
    </NavLink>
  );
}

function Account({ me }: { me: Me }) {
  return (
    <Dropdown
      label="账号"
      align="end"
      className="w-52"
      triggerClassName={buttonVariants({ variant: "ghost", className: "gap-2 px-1.5 sm:pr-2.5" })}
      trigger={
        <>
          <UserAvatar user={me} className="size-7" />
          <span className="max-w-32 truncate text-foreground max-sm:hidden">{me.display_name}</span>
          <ChevronDown className="size-3.5 max-sm:hidden" />
        </>
      }
    >
      <div className="px-2.5 pt-1.5 pb-2">
        <p className="font-medium">{me.display_name}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {me.frozen ? "账号已冻结，仅可浏览" : "鼠洞账号"}
        </p>
      </div>
      <div className="mx-1 my-1 h-px bg-border" />
      {!me.frozen && (
        <Link to="/me" className={menuItem}>
          <User className="text-muted-foreground" />
          我的
        </Link>
      )}
      {/* A full load leaves nothing of the member's in the page, such as the table the
              browser keeps for filtering. */}
      <form method="post" action="/logout">
        <button type="submit" className={menuItem}>
          <LogOut className="text-muted-foreground" />
          退出登录
        </button>
      </form>
    </Dropdown>
  );
}

// Phones: every page, in the bottom bar's order first, and the group's site after them.
function NavDrawer({
  pages,
  leftAt,
}: {
  pages: ReturnType<typeof pagesFor>;
  leftAt: (to: string) => string;
}) {
  return (
    <Drawer
      label="导航"
      triggerClassName={buttonVariants({
        variant: "ghost",
        size: "icon",
        className: "-ml-2 lg:hidden",
      })}
      trigger={<MenuIcon className="size-5" />}
    >
      <div className="flex-1 space-y-1 overflow-y-auto overscroll-contain p-3">
        {[...pages.first, ...pages.mine, ...pages.rest].map((page) => (
          <NavLink key={page.to} to={leftAt(page.to)} end={page.to === "/"} className={drawerLink}>
            {page.label}
            <Waiting count={page.waiting} />
          </NavLink>
        ))}
        {pages.admin.length > 0 && (
          <>
            <p className="px-4 pt-4 pb-1 text-xs text-muted-foreground">管理</p>
            {pages.admin.map((page) => (
              <NavLink key={page.to} to={leftAt(page.to)} className={drawerLink}>
                {page.label}
              </NavLink>
            ))}
          </>
        )}
      </div>
      <a
        href={MAIN_SITE}
        className="m-3 mt-0 flex h-12 shrink-0 items-center gap-2.5 rounded-full px-4 text-[15px] hover:bg-accent"
      >
        <img src="/mousebaoyan.webp" alt="" width={20} height={20} className="rounded-full" />
        鼠群官网
      </a>
    </Drawer>
  );
}

function drawerLink({ isActive }: { isActive: boolean }) {
  return cn(
    "flex h-12 items-center rounded-full px-4 text-[15px]",
    isActive ? "selected" : "text-foreground hover:bg-accent",
  );
}

const BAR_ITEM = "flex flex-1 flex-col items-center justify-center gap-1 text-xs";

// One of the bottom bar's places, its icon in a pill when it is the page shown.
function BarItem({ icon: Icon, label, on }: { icon: LucideIcon; label: string; on: boolean }) {
  return (
    <>
      <span
        className={cn(
          "flex h-8 w-14 items-center justify-center rounded-full",
          on ? "selected" : "text-muted-foreground",
        )}
      >
        <Icon className="size-5" />
      </span>
      <span className={on ? "font-medium text-foreground" : "text-muted-foreground"}>{label}</span>
    </>
  );
}

// Phones: the pages opened most within the thumb's reach. Guests sign in from here.
function BottomBar({
  pages,
  leftAt,
  loginNext,
}: {
  pages: ReturnType<typeof pagesFor>;
  leftAt: (to: string) => string;
  loginNext: string | null;
}) {
  return (
    <nav
      aria-label="主导航"
      className="bottom-bar fixed inset-x-0 bottom-0 z-40 flex h-16 border-t bg-card lg:hidden"
    >
      {pages.first.map((page) => (
        <NavLink key={page.to} to={leftAt(page.to)} end={page.to === "/"} className={BAR_ITEM}>
          {({ isActive }) => <BarItem icon={page.icon} label={page.short} on={isActive} />}
        </NavLink>
      ))}
      {pages.mine.map((page) => (
        <NavLink key={page.to} to={page.to} className={BAR_ITEM}>
          {({ isActive }) => <BarItem icon={User} label={page.label} on={isActive} />}
        </NavLink>
      ))}
      {loginNext !== null && (
        <MembersOnly next={loginNext} className={BAR_ITEM}>
          <BarItem icon={LogIn} label="登录" on={false} />
        </MembersOnly>
      )}
    </nav>
  );
}
