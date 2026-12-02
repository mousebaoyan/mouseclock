import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { Link } from "react-router";
import { cn } from "cn";
import { Follow } from "./follow.tsx";
import { ChevronDown } from "./icons.tsx";
import { List, Row } from "./list.tsx";
import { SchoolLogo } from "./school-logo.tsx";
import { COLLEGE_KINDS, CollegeTags, TierTag } from "./tags.tsx";
import { regionsOf } from "../college-list.ts";
import type { loader } from "../routes/colleges.tsx";

type School = Awaited<ReturnType<typeof loader>>["schools"][number];
type Group = { initial: string; schools: Omit<School, "short_names">[] };

export function CollegeDirectory({ groups, followed }: { groups: Group[]; followed: number[] }) {
  const root = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(groups[0].initial);
  const [dragging, setDragging] = useState(false);
  const lastJump = useRef("");

  useEffect(() => {
    let frame = 0;
    function update() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const sections = groups.flatMap(({ initial }) => {
          const section = document.getElementById(`school-letter-${initial}`);
          return section ? [section] : [];
        });
        const current = sections.findLast((section) => section.getBoundingClientRect().top <= 96);
        const atEnd = scrollY + innerHeight >= document.documentElement.scrollHeight - 2;
        setActive((atEnd ? sections.at(-1) : (current ?? sections[0]))?.dataset.letter ?? "");
      });
    }
    update();
    addEventListener("scroll", update, { passive: true });
    addEventListener("resize", update);
    const observer = new ResizeObserver(update);
    if (root.current) observer.observe(root.current);
    return () => {
      cancelAnimationFrame(frame);
      removeEventListener("scroll", update);
      removeEventListener("resize", update);
      observer.disconnect();
    };
  }, [groups]);

  function jump(initial: string) {
    document
      .getElementById(`school-letter-${initial}`)
      ?.scrollIntoView({ block: "start", behavior: "instant" });
    setActive(initial);
  }

  // Pointer capture keeps both mouse drags and touch slides going outside the narrow rail.
  // Hit-test its letters by screen position, since captured events always target the rail.
  function jumpAt(e: PointerEvent<HTMLElement>) {
    const letters = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-initial]")];
    const letter =
      letters.find((item) => e.clientY < item.getBoundingClientRect().bottom) ?? letters.at(-1);
    const initial = letter?.dataset.initial;
    if (initial && initial !== lastJump.current) {
      lastJump.current = initial;
      jump(initial);
    }
  }

  return (
    <div ref={root} className="relative pr-8 sm:pr-12">
      <div className="space-y-7">
        {groups.map(({ initial, schools }) => (
          <section
            key={initial}
            id={`school-letter-${initial}`}
            data-letter={initial}
            aria-labelledby={`school-letter-heading-${initial}`}
            className="scroll-mt-20 last:min-h-[calc(100svh-10rem)]"
          >
            <div className="mb-3 flex items-center gap-3">
              <h2
                id={`school-letter-heading-${initial}`}
                className="text-2xl font-semibold text-primary"
              >
                {initial}
              </h2>
              <span className="h-px flex-1 bg-border" />
              <span className="text-xs text-muted-foreground">{schools.length} 所</span>
            </div>
            <div className="space-y-2.5">
              {schools.map((school) => (
                <SchoolPanel key={school.id} school={school} followed={followed} />
              ))}
            </div>
          </section>
        ))}
      </div>
      <div className="pointer-events-none fixed top-20 right-1 bottom-20 z-30 flex items-center sm:right-3 xl:right-[max(0.75rem,calc((100vw-80rem)/2))]">
        <nav
          aria-label="学校首字母快捷跳转"
          className="pointer-events-auto relative flex max-h-full touch-none flex-col rounded-full border bg-card px-0.5 py-2 shadow-card select-none"
          onPointerDown={(e) => {
            if (!e.isPrimary || e.button !== 0) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            lastJump.current = "";
            setDragging(true);
            jumpAt(e);
          }}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) jumpAt(e);
          }}
          onPointerUp={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId))
              e.currentTarget.releasePointerCapture(e.pointerId);
          }}
          onPointerCancel={() => setDragging(false)}
          onLostPointerCapture={() => setDragging(false)}
        >
          {groups.map(({ initial }) => (
            <a
              key={initial}
              href={`#school-letter-${initial}`}
              data-initial={initial}
              aria-label={`跳转到 ${initial} 开头的学校`}
              aria-current={active === initial ? "location" : undefined}
              onClick={(e) => {
                e.preventDefault();
                jump(initial);
              }}
              className={cn(
                "flex min-h-0 w-7 flex-[0_1_1.5rem] items-center justify-center rounded-full text-xs font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring",
                active === initial
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              {initial}
            </a>
          ))}
          {dragging && (
            <span
              aria-hidden="true"
              className="absolute top-1/2 right-full mr-3 flex size-14 -translate-y-1/2 items-center justify-center rounded-2xl bg-primary text-3xl font-semibold text-primary-foreground shadow-pop"
            >
              {active}
            </span>
          )}
        </nav>
      </div>
    </div>
  );
}

function SchoolPanel({
  school,
  followed,
}: {
  school: Omit<School, "short_names">;
  followed: number[];
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const animation = useRef<Animation | null>(null);
  const fade = useRef<Animation | null>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(
    () => () => {
      animation.current?.cancel();
      fade.current?.cancel();
    },
    [],
  );

  function toggle(e: MouseEvent<HTMLElement>) {
    e.preventDefault();
    const panel = details.current;
    const body = content.current;
    if (!panel || !body) return;
    const from = panel.getBoundingClientRect().height;
    const opacity = getComputedStyle(body).opacity;
    const transform = getComputedStyle(body).transform;
    const running = animation.current !== null;
    animation.current?.cancel();
    fade.current?.cancel();
    const opening = !expanded;
    setExpanded(opening);
    panel.open = true;
    const summary = e.currentTarget.getBoundingClientRect().height;
    const to = summary + (opening ? body.getBoundingClientRect().height : 0);
    const motion = panel.animate(
      { height: [`${from}px`, `${to}px`] },
      {
        duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 300,
        easing: "cubic-bezier(0.2, 0, 0, 1)",
      },
    );
    animation.current = motion;
    fade.current = body.animate(
      {
        opacity: [opening && !running ? "0" : opacity, opening ? "1" : "0"],
        transform: [transform, opening ? "translateY(0)" : "translateY(-6px)"],
      },
      { duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 300 },
    );
    motion.onfinish = () => {
      panel.open = opening;
      animation.current = null;
    };
  }

  return (
    <details
      ref={details}
      className="card overflow-hidden"
      onToggle={(e) => {
        if (!animation.current) setExpanded(e.currentTarget.open);
      }}
    >
      <summary
        onClick={toggle}
        className="flex cursor-pointer list-none items-center gap-3 px-3 py-4 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-5 [&::-webkit-details-marker]:hidden"
      >
        <SchoolLogo school={school} size="md" />
        <div className="min-w-0 flex-1">
          <h3 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[15px] font-semibold sm:text-base">
            {school.name}
            <TierTag tier={school.tier} />
          </h3>
          <p className="mt-1 text-xs text-muted-foreground sm:text-[13px]">
            {regionsOf(school).join("、")}
            <span className="mx-2" aria-hidden="true">
              ·
            </span>
            {school.colleges.length} 个学院
          </p>
        </div>
        <ChevronDown
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform duration-300 ease-out",
            expanded && "rotate-180",
          )}
        />
      </summary>
      <div ref={content}>
        <List bare className="border-t">
          {school.colleges.map((college) => (
            <Row
              key={college.id}
              title={
                <>
                  <span className="text-[15px] font-medium">
                    <Link to={`/colleges/${college.id}`} className="link">
                      {college.name}
                    </Link>
                  </span>
                  <CollegeTags tags={college.tags} />
                </>
              }
              meta={
                <>
                  {college.kind !== "college" && (
                    <span>{COLLEGE_KINDS[college.kind] ?? college.kind}</span>
                  )}
                  <span>{college.region}</span>
                  {college.directions.length > 0 && (
                    <span>招生方向：{college.directions.join("、")}</span>
                  )}
                </>
              }
              side={<Follow college={college.id} following={followed.includes(college.id)} />}
            />
          ))}
        </List>
      </div>
    </details>
  );
}
