import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useLocation, useRouteLoaderData } from "react-router";
import { Popup, useDismiss } from "./disclosure.tsx";
import { buttonVariants } from "./ui/button.tsx";
import { MAIN_SITE } from "../../server/platform/site.ts";
import type { loader as rootLoader } from "../root.tsx";

// What only members do (design §6.2), such as subscribing, as guests and frozen accounts see it:
// it looks as it does to members, and pressing it says why not and leads to logging in with
// mousehole, or to joining the group first. `next` is where logging in comes back to.
export function MembersOnly({
  className,
  next,
  children,
}: {
  className: string;
  next?: string;
  children: ReactNode;
}) {
  const frozen = Boolean(useRouteLoaderData<typeof rootLoader>("root")?.me?.frozen);
  const { pathname, search } = useLocation();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const why = useId();
  useDismiss(
    open,
    (escaped) => {
      setOpen(false);
      if (escaped) button.current?.focus();
    },
    [button, panel],
  );
  // The focus goes to the first way on, so Tab and Enter take it from there; each way on carries
  // the words, so screen readers read why with it.
  useEffect(() => {
    if (open) panel.current?.querySelector("a")?.focus();
  }, [open]);
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={className}
      >
        {children}
      </button>
      {open && (
        <Popup anchor={button} panel={panel} onLeave={() => setOpen(false)} className="w-72">
          <div className="space-y-3 p-4 text-[13px] leading-relaxed">
            <p id={why}>
              {frozen
                ? "账号已冻结：你已不在鼠群中，重新加入后才能使用此功能"
                : "查看快照、订阅提醒、关注学院等功能仅限鼠群成员使用，请使用鼠洞账号登录。如未加入鼠群，请先加群"}
            </p>
            <div className="flex gap-2">
              {!frozen && (
                // A page of the server, not of the router: it goes on to mousehole.
                <a
                  href={`/login?next=${encodeURIComponent(next ?? pathname + search)}`}
                  aria-describedby={why}
                  className={buttonVariants({ size: "sm", className: "flex-1" })}
                >
                  登录
                </a>
              )}
              <a
                href={`${MAIN_SITE}/join`}
                aria-describedby={why}
                className={buttonVariants({ variant: "outline", size: "sm", className: "flex-1" })}
              >
                加入鼠群
              </a>
            </div>
          </div>
        </Popup>
      )}
    </>
  );
}
