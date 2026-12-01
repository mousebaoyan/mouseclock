import { useId, useRef, useState, type PointerEvent } from "react";
import { Popup, useDismiss } from "~/components/disclosure";
import { CircleHelp } from "~/components/icons";

// A note that would crowd the page if it were always there, such as how a figure is worked out,
// behind a circled question mark. The mouse over the mark or the note shows it, a moment's grace
// to cross between them; a click, a tap or a key pins it until a press outside, Esc or Tab away.
// Screen readers read it with the button.
export function HelpTip({ children }: { children: string }) {
  const [pinned, setPinned] = useState(false);
  const [hovering, setHovering] = useState(false);
  const open = pinned || hovering;
  const leaving = useRef<ReturnType<typeof setTimeout>>(undefined);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  function close() {
    setPinned(false);
    setHovering(false);
  }
  useDismiss(open, close, [button, panel]);
  function hover(e: PointerEvent, on: boolean) {
    if (e.pointerType !== "mouse") return;
    clearTimeout(leaving.current);
    if (on) setHovering(true);
    else leaving.current = setTimeout(() => setHovering(false), 150);
  }
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-label="说明"
        aria-describedby={id}
        aria-expanded={open}
        onPointerEnter={(e) => hover(e, true)}
        onPointerLeave={(e) => hover(e, false)}
        onClick={() => setPinned(!pinned)}
        onKeyDown={(e) => {
          if (e.key === "Tab") close();
        }}
        className="touch-target inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/30 aria-expanded:text-foreground"
      >
        <CircleHelp className="size-4" />
      </button>
      <span id={id} hidden>
        {children}
      </span>
      {open && (
        <Popup anchor={button} panel={panel} onLeave={close} className="max-w-64">
          <div
            aria-hidden
            onPointerEnter={(e) => hover(e, true)}
            onPointerLeave={(e) => hover(e, false)}
            className="px-3 py-2 text-xs leading-relaxed"
          >
            {children}
          </div>
        </Popup>
      )}
    </>
  );
}
