import type { z } from "@hono/zod-openapi";
import { Link } from "react-router";
import type { ExpectedNotice } from "../../server/modules/programs/schemas.ts";
import { formatTime } from "../../server/modules/programs/time.ts";
import { CollegeLink } from "./college-link.tsx";
import { Panel } from "./page.tsx";
import { Missing } from "./program.tsx";
import { SchoolLogo } from "./school-logo.tsx";
import { KindTag } from "./tags.tsx";
import { Table, Td, Tr } from "./ui/table.tsx";

type Expected = z.infer<typeof ExpectedNotice>;

// 预计什么时候发通知 (design §9.5): on the table, with whose they are; on a college's page, its own.
// A table on wide screens, so the dates line up; each one in a few lines on phones.
export function ExpectedNotices({
  title,
  expected,
  thisYear,
  withCollege,
}: {
  title: string;
  expected: Expected[];
  thisYear: number;
  withCollege?: boolean;
}) {
  const key = ({ college, kind }: Expected) => `${college.id}-${kind}`;
  return (
    <Panel title={title} help="根据上一届的时间推测，只显示到旬，请以原文为准" flush>
      <Table
        bare
        className="max-lg:hidden"
        head={[...(withCollege ? ["学院"] : []), "类型", "预计发通知", "截止", "上一届"]}
      >
        {expected.map((item) => (
          <Tr key={key(item)}>
            {withCollege && (
              <Td className="text-left">
                <College college={item.college} />
              </Td>
            )}
            <Td>
              <KindTag kind={item.kind} />
            </Td>
            <Td nowrap>{formatTime(item.published, thisYear)}</Td>
            <Td nowrap>{item.deadline ? formatTime(item.deadline, thisYear) : <Missing />}</Td>
            <Td nowrap>
              <Previous previous={item.previous} thisYear={thisYear} />
            </Td>
          </Tr>
        ))}
      </Table>
      <ul className="divide-y lg:hidden">
        {expected.map((item) => (
          <li key={key(item)} className="px-4 py-3 text-sm sm:px-5">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              {withCollege && <College college={item.college} />}
              <KindTag kind={item.kind} />
            </div>
            <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5">
              <Labelled label="预计发通知">{formatTime(item.published, thisYear)}</Labelled>
              {item.deadline && (
                <Labelled label="截止">{formatTime(item.deadline, thisYear)}</Labelled>
              )}
            </div>
            <p className="mt-0.5 text-[13px] text-muted-foreground">
              上一届：
              <Previous previous={item.previous} thisYear={thisYear} />
            </p>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function College({ college }: { college: Expected["college"] }) {
  return (
    <span className="flex items-center gap-2.5">
      <SchoolLogo school={college.school} size="sm" />
      <CollegeLink school={college.school} college={college} className="font-medium" />
    </span>
  );
}

// When the last cohort's came out and closed, opening its program to check against.
function Previous({ previous, thisYear }: { previous: Expected["previous"]; thisYear: number }) {
  return (
    <Link to={`/programs/${previous.id}`} className="link">
      发通知 {formatTime({ date: previous.published_on }, thisYear)}
      {previous.deadline && `，截止 ${formatTime(previous.deadline, thisYear)}`}
    </Link>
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
