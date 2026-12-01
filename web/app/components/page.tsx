import type { ReactNode } from "react";
import { Link } from "react-router";
import { cn } from "~/cn";
import { ChevronRight } from "~/components/icons";
import { HelpTip } from "~/components/ui/help-tip";
import { useLeftAt } from "../left-at.ts";

// Every page has the same width, the header's.
export const WIDTH = "mx-auto w-full max-w-7xl px-4 sm:px-6";

// The frame every page shares. A list's page shows no heading of its own: the nav already says
// where it is, and the page starts with the list's controls. A page of one thing, such as a
// program, is headed by its name, with where it sits above, its tags beneath and its school's
// emblem (`logo`) beside it.
export function Page({
  title,
  logo,
  meta,
  crumbs,
  actions,
  hideTitle,
  children,
}: {
  title: ReactNode;
  logo?: ReactNode;
  meta?: ReactNode;
  crumbs?: { to: string; label: string }[];
  actions?: ReactNode;
  hideTitle?: boolean;
  children: ReactNode;
}) {
  const leftAt = useLeftAt();
  return (
    <main className={cn(WIDTH, "space-y-5 pt-6 pb-14 sm:pt-8")}>
      {hideTitle ? (
        <h1 className="sr-only">{title}</h1>
      ) : (
        <header className="space-y-2">
          {crumbs && (
            <nav aria-label="位置" className="flex flex-wrap items-center gap-1 text-[13px]">
              {crumbs.map((crumb) => (
                <span key={crumb.to} className="flex items-center gap-1">
                  <Link
                    to={leftAt(crumb.to)}
                    className="touch-target text-muted-foreground hover:text-primary"
                  >
                    {crumb.label}
                  </Link>
                  <ChevronRight className="size-3.5 text-subtle-foreground" />
                </span>
              ))}
            </nav>
          )}
          <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-3">
            <div className="flex min-w-0 items-center gap-4">
              {logo}
              <div className="min-w-0">
                <h1 className="text-xl font-semibold tracking-tight text-pretty sm:text-2xl">
                  {title}
                </h1>
                {meta && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                    {meta}
                  </div>
                )}
              </div>
            </div>
            {actions && (
              <div className="flex flex-wrap items-center gap-2 max-sm:w-full">{actions}</div>
            )}
          </div>
        </header>
      )}
      {children}
    </main>
  );
}

// A white block of a page with an optional title bar; `flush` leaves out the padding for lists
// and tables that run to its edges. Under the title goes what it is about (`description`), such
// as whose it is; how it works goes behind a question mark beside the title (`help`).
export function Panel({
  title,
  description,
  help,
  actions,
  flush,
  id,
  className,
  children,
}: {
  title?: ReactNode;
  description?: ReactNode;
  help?: string;
  actions?: ReactNode;
  flush?: boolean;
  id?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className={cn("card scroll-mt-20 overflow-hidden", className)}>
      {title && (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b px-4 py-3.5 sm:px-5">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h2 className="text-[15px] font-semibold">{title}</h2>
              {help && <HelpTip>{help}</HelpTip>}
            </div>
            {description && (
              <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">
                {description}
              </p>
            )}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      <div className={flush ? undefined : "p-4 sm:p-5"}>{children}</div>
    </section>
  );
}

// Labelled facts side by side, which wrap onto more rows on narrow screens.
export function Facts({
  items,
  className,
}: {
  items: { label: string; value: ReactNode }[];
  className?: string;
}) {
  return (
    <dl
      className={cn(
        "card grid grid-cols-2 gap-px overflow-hidden bg-border sm:grid-cols-[repeat(auto-fit,minmax(11rem,1fr))]",
        className,
      )}
    >
      {items.map((item) => (
        <div key={item.label} className="bg-card px-4 py-3.5 sm:px-5">
          <dt className="text-xs text-muted-foreground">{item.label}</dt>
          <dd className="mt-1.5 text-[15px] font-semibold tabular-nums">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

// What a list says when it has nothing to show.
export function Empty({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("card px-6 py-14 text-center text-sm text-muted-foreground", className)}>
      {children}
    </div>
  );
}
