import { Link } from "react-router";
import { cn } from "~/cn";

// A filter that takes exactly one of a few choices, side by side in one outlined pill, each a link
// to the address with it picked; a count beside a choice says how many it would show. On phones
// the pill fills the width and counts go under their choices, so all of them fit. A choice that
// can't be had is there but greyed, so the others keep their places.
export function Segmented({
  label,
  items,
}: {
  label: string;
  items: { to: string; label: string; count?: number; on: boolean; disabled?: boolean }[];
}) {
  return (
    <fieldset className="flex w-full min-w-0 rounded-full border border-input sm:inline-flex sm:w-auto">
      <legend className="sr-only">{label}</legend>
      {items.map((item, i) => {
        const look = cn(
          "flex flex-1 flex-col items-center justify-center border-l border-input px-1 py-1.5 text-[13px] leading-tight whitespace-nowrap sm:h-8 sm:flex-none sm:flex-row sm:gap-1.5 sm:px-3.5 sm:py-0",
          i === 0 && "rounded-l-full border-l-0",
          i === items.length - 1 && "rounded-r-full",
        );
        const content = (
          <>
            {item.label}
            {item.count !== undefined && <span className="text-xs tabular-nums">{item.count}</span>}
          </>
        );
        return item.disabled ? (
          <span
            key={item.label}
            aria-disabled="true"
            className={cn(look, "text-muted-foreground/50")}
          >
            {content}
          </span>
        ) : (
          <Link
            key={item.label}
            to={item.to}
            replace
            preventScrollReset
            aria-current={item.on ? "true" : undefined}
            className={cn(
              look,
              item.on ? "selected" : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            {content}
          </Link>
        );
      })}
    </fieldset>
  );
}
