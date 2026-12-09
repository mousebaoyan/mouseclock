import { useRef, useState, type MouseEvent } from "react";
import { flushSync } from "react-dom";

// Slides `box` from its height now to its height with the content open or shut, so what lies below
// moves down and back up instead of jumping; `show` opens or shuts the content at once. With
// reduced motion, or no overflow: clip to keep the content inside while it slides (Safari 15), it
// leaves the box alone and returns false, for the caller to open or shut it at once.
function slide(box: HTMLElement, open: boolean, show: (open: boolean) => void) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches || !CSS.supports("overflow-y", "clip"))
    return false;
  // A second click while it slides turns it back from where it is.
  const running = box.getAnimations().find(({ id }) => id === "open" || id === "close");
  const opening = !open || running?.id === "close";
  const from = box.offsetHeight;
  running?.cancel();
  show(false);
  const closed = box.offsetHeight;
  show(true);
  const animation = box.animate(
    {
      height: [`${from}px`, `${opening ? box.offsetHeight : closed}px`],
      overflowY: ["clip", "clip"],
    },
    { duration: 250, easing: "cubic-bezier(0.2, 0, 0, 1)", id: opening ? "open" : "close" },
  );
  if (!opening) animation.onfinish = () => show(false);
  return true;
}

// A <summary>'s click handler that slides its <details>. The <details> stays native: find-in-page
// still opens it, and a click on a link in the summary does as it always does.
export function slideDetails(event: MouseEvent<HTMLElement>) {
  const details = event.currentTarget.parentElement;
  if (
    details instanceof HTMLDetailsElement &&
    !(event.target instanceof Element && event.target.closest("a, button")) &&
    slide(details, details.open, (open) => {
      details.open = open;
    })
  )
    event.preventDefault();
}

// A panel a button opens and shuts: `toggle` slides `box`, which holds the panel while it is open.
// The panel's content is rendered once it has `opened` and stays, hidden while shut, as a
// <details> keeps its own: shutting it to measure does not lose what was done in it.
export function useSlide<T extends HTMLElement>(initial: boolean) {
  const [open, setOpen] = useState(initial);
  const [opened, setOpened] = useState(initial);
  const box = useRef<T>(null);
  function show(shown: boolean) {
    setOpen(shown);
    if (shown) setOpened(true);
  }
  function toggle() {
    if (!box.current || !slide(box.current, open, (shown) => flushSync(() => show(shown))))
      show(!open);
  }
  return { open, opened, toggle, box };
}
