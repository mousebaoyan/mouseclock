import { useSyncExternalStore } from "react";

// A short message at the foot of the screen, for what no place on the page can say. Kept outside
// React so that anything can raise one; <Toaster /> in the root shows it, one at a time.
let shown: string | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function show(message: string | null) {
  shown = message;
  for (const listener of listeners) listener();
}

export function toast(message: string) {
  clearTimeout(timer);
  timer = setTimeout(() => show(null), 4000);
  show(message);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function Toaster() {
  const message = useSyncExternalStore(
    subscribe,
    () => shown,
    () => null,
  );
  return (
    // Above the phones' bottom bar (site-header.tsx).
    <output className="pointer-events-none fixed inset-x-0 bottom-6 z-50 flex justify-center px-4 max-lg:bottom-22">
      {message && (
        <span className="max-w-sm rounded-xl bg-foreground px-4 py-2.5 text-sm text-background shadow-lg">
          {message}
        </span>
      )}
    </output>
  );
}
