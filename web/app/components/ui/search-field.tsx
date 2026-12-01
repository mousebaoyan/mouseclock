import type * as React from "react";
import { cn } from "~/cn";
import { Search } from "~/components/icons";

// Every search box of the site, as Material 3's search bar: a pill with a magnifier in it.
// `className` places it in its row; the rest goes to the input.
export function SearchField({
  label,
  className,
  ...props
}: Omit<React.ComponentProps<"input">, "type"> & { label: string }) {
  return (
    <label className={cn("relative block min-w-0", className)}>
      <span className="sr-only">{label}</span>
      <Search className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-muted-foreground" />
      <input
        type="search"
        {...props}
        className="field rounded-full border-transparent bg-muted pl-10 focus-visible:border-primary"
      />
    </label>
  );
}
