import type { z } from "@hono/zod-openapi";
import { Link } from "react-router";
import type { ExpectedNotice } from "../../server/modules/programs/schemas.ts";
import { formatTime } from "../../server/modules/programs/time.ts";
import { Panel } from "./page.tsx";
import { KindTag } from "./tags.tsx";

// 预计什么时候发通知 (design §9.5): on the table, with whose they are; on a college's page, its own.
export function ExpectedNotices({
  title,
  expected,
  thisYear,
  withCollege,
}: {
  title: string;
  expected: z.infer<typeof ExpectedNotice>[];
  thisYear: number;
  withCollege?: boolean;
}) {
  return (
    <Panel title={title} description="照上一届的时间推测，只到旬，以原文为准" flush>
      <ul className="divide-y">
        {expected.map(({ college, kind, published, deadline, previous }) => (
          <li key={`${college.id}-${kind}`} className="px-4 py-3 text-sm sm:px-5">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              {withCollege && (
                <Link to={`/colleges/${college.id}`} className="font-medium hover:text-primary">
                  {college.school.name} {college.name}
                </Link>
              )}
              <KindTag kind={kind} />
            </div>
            <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5">
              <Labelled label="预计发通知">{formatTime(published, thisYear)}</Labelled>
              {deadline && <Labelled label="截止">{formatTime(deadline, thisYear)}</Labelled>}
            </div>
            <p className="mt-0.5 text-[13px] text-muted-foreground">
              <Link to={`/programs/${previous.id}`} className="link">
                上一届
              </Link>
              ：发通知 {formatTime({ date: previous.published_on }, thisYear)}
              {previous.deadline && `，截止 ${formatTime(previous.deadline, thisYear)}`}
            </p>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function Labelled({ label, children }: { label: string; children: string }) {
  return (
    <span className="whitespace-nowrap">
      <span className="mr-1.5 text-subtle-foreground">{label}</span>
      {children}
    </span>
  );
}
