import { Link } from "react-router";
import { cn } from "~/cn";

// A college by its school's name and its own, opening its page, as written beside the school's
// emblem: there it reads as a heading, so the colour marks it as a link and an underline shows only
// under the pointer. Each name stays whole: one that doesn't fit moves to the next line, rather
// than break after a bracket as in 「（深圳）高等研究院」. The span keeps the link inline in a flex
// row, so the space beside a short first line isn't a link too.
export function CollegeLink({
  school,
  college,
  className,
}: {
  school: { name: string };
  college: { id: number; name: string };
  className?: string;
}) {
  return (
    <span className="min-w-0">
      <Link
        to={`/colleges/${college.id}`}
        className={cn("group/name text-primary break-keep wrap-anywhere", className)}
      >
        <span className={NAME}>{school.name}</span> <span className={NAME}>{college.name}</span>
      </Link>
    </span>
  );
}

const NAME = "inline-block max-w-full underline-offset-4 group-hover/name:underline";
