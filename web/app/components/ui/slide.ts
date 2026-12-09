import type { MouseEvent } from "react";

// A <summary>'s click handler that slides its <details> open or shut, so what lies below moves
// down and back up instead of jumping. The <details> stays native: find-in-page still opens it,
// and with reduced motion, a click on a link in the summary, or no overflow: clip to keep the
// content inside while it slides (Safari 15), the browser does as it always does.
export function slideDetails(event: MouseEvent<HTMLElement>) {
  const details = event.currentTarget.parentElement;
  if (
    !(details instanceof HTMLDetailsElement) ||
    (event.target instanceof Element && event.target.closest("a, button")) ||
    matchMedia("(prefers-reduced-motion: reduce)").matches ||
    !CSS.supports("overflow-y", "clip")
  )
    return;
  event.preventDefault();
  // A second click while it slides turns it back from where it is.
  const running = details.getAnimations().find(({ id }) => id === "open" || id === "close");
  const opening = !details.open || running?.id === "close";
  const from = details.offsetHeight;
  running?.cancel();
  details.open = false;
  const closed = details.offsetHeight;
  details.open = true;
  const animation = details.animate(
    {
      height: [`${from}px`, `${opening ? details.offsetHeight : closed}px`],
      overflowY: ["clip", "clip"],
    },
    { duration: 250, easing: "cubic-bezier(0.2, 0, 0, 1)", id: opening ? "open" : "close" },
  );
  if (!opening) {
    animation.onfinish = () => {
      details.open = false;
    };
  }
}
