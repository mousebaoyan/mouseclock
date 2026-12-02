import type { InferResponseType } from "hono/client";
import { useState, type ReactNode } from "react";
import {
  Link,
  useLocation,
  useSearchParams,
  type ShouldRevalidateFunctionArgs,
} from "react-router";
import { Follow } from "~/components/follow";
import { ChipGroup, FilterBar, keepOnly, SearchBox, useFilters } from "~/components/filters";
import { List, Row } from "~/components/list";
import { Empty, Page } from "~/components/page";
import { SchoolLogo } from "~/components/school-logo";
import { Missing } from "~/components/program";
import { COLLEGE_KINDS, CollegeTags, TierTag } from "~/components/tags";
import { ChevronDown } from "~/components/icons";
import { TIER_FILTERS } from "~/tiers";
import { MultiSelect, Select } from "~/components/ui/select";
import { Table, Td, Tr } from "~/components/ui/table";
import { apiContext, type createApi } from "../api.server.ts";
import { readApi, readIfMember } from "../api.ts";
import { collegeView, expandsColleges, regionsOf, SORTS } from "../college-list.ts";
import { currentCohort } from "../time.ts";
import type { Route } from "./+types/colleges.ts";

type Api = ReturnType<typeof createApi>;
type CollegeList = InferResponseType<Api["colleges"]["$get"], 200>;
type Follows = InferResponseType<Api["me"]["follows"]["$get"], 200>;
// The short names are only for search; the rows go without them.
type School = Omit<CollegeList["schools"][number], "short_names">;

export function meta() {
  return [{ title: "院校清单 · 鼠钟" }, { name: "description", content: "鼠钟收录的学校与学院" }];
}

// Every school, a few kilobytes compressed, and the colleges one follows. The page filters and
// searches them itself (college-list.ts), at once, as the table does (design §14).
export async function loader({ context }: Route.LoaderArgs) {
  const api = context.get(apiContext);
  const query = { cohort: String(currentCohort(new Date())) };
  const [{ schools }, follows] = await Promise.all([
    api.colleges.$get().then(readApi<CollegeList>),
    api.me.follows.$get({ query }).then(readIfMember<Follows>),
  ]);
  return { schools, followed: follows?.follows.map((f) => f.college.id) ?? [] };
}

// Changing only the filters asks the server for nothing; following a college, or opening the list
// again from the menu, does.
export function shouldRevalidate({
  currentUrl,
  nextUrl,
  formMethod,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  const queryOnly =
    formMethod === undefined &&
    currentUrl.pathname === nextUrl.pathname &&
    currentUrl.search !== nextUrl.search;
  return !queryOnly && defaultShouldRevalidate;
}

export default function Colleges({ loaderData }: Route.ComponentProps) {
  const [params, setParams] = useSearchParams();
  const { followed } = loaderData;
  const { schools, total, colleges, filters, counts, regions, directions, tags } = collegeView(
    loaderData.schools,
    params,
  );
  const { search } = useLocation();
  const { set } = useFilters();
  const active =
    filters.tiers.length +
      filters.regions.length +
      filters.directions.length +
      filters.tags.length >
    0;
  const filtered = active || Boolean(filters.q);
  return (
    <Page title="院校清单" hideTitle>
      <FilterBar
        search={<SearchBox value={filters.q} placeholder="搜索学校或学院名称" />}
        selects={
          <>
            <MultiSelect
              aria-label="地区"
              all="全部地区"
              picked={filters.regions}
              onPickedChange={(values) => set("region", values)}
              options={regions.map((r) => ({ value: r, label: r, count: counts.region[r] ?? 0 }))}
              className="sm:w-36"
            />
            <MultiSelect
              aria-label="方向"
              all="全部方向"
              picked={filters.directions}
              onPickedChange={(values) => set("direction", values)}
              options={directions.map((d) => ({
                value: d,
                label: d,
                count: counts.direction[d] ?? 0,
              }))}
              className="sm:w-36"
            />
            <MultiSelect
              aria-label="学院标签"
              all="全部标签"
              picked={filters.tags}
              onPickedChange={(values) => set("tag", values)}
              options={tags.map((t) => ({ value: t, label: t, count: counts.tag[t] ?? 0 }))}
              className="sm:w-36"
            />
            <Select
              aria-label="排序"
              value={filters.sort}
              onValueChange={(value) => set("sort", value)}
              options={SORTS}
              className="sm:w-34"
            />
          </>
        }
        rows={[
          {
            label: "层次",
            content: (
              <ChipGroup
                name="tier"
                label="层次"
                picked={filters.tiers}
                choices={TIER_FILTERS}
                counts={counts.tier}
              />
            ),
          },
        ]}
        active={active}
        clear={filtered ? keepOnly(search, ["sort"]) : null}
      />
      {schools.length === 0 ? (
        <Empty>
          {filtered ? "没有符合条件的院校" : "尚未收录院校"}
          <Link to="/requests?new" className="link">
            没找到想要的学院？求收录
          </Link>
        </Empty>
      ) : (
        <div>
          <p className="mb-4 text-[13px] text-muted-foreground">
            共 {total} 所学校、{colleges} 个学院
          </p>
          <SchoolTable schools={schools} followed={followed} search={search} />
          <Schools
            schools={schools}
            followed={followed}
            expandAll={expandsColleges(filters)}
            openSchools={params.getAll("open").map(Number)}
            filterKey={`${filters.q}|${filters.tiers.join(",")}|${filters.regions.join(",")}|${filters.directions.join(",")}|${filters.tags.join(",")}`}
            search={search}
            onOpenChange={(schoolId, open) => {
              if (expandsColleges(filters)) return;
              const next = new URLSearchParams(params);
              const openSchools = new Set(next.getAll("open"));
              if (open) openSchools.add(String(schoolId));
              else openSchools.delete(String(schoolId));
              next.delete("open");
              for (const id of openSchools) next.append("open", id);
              setParams(next, { replace: true, preventScrollReset: true });
            }}
          />
        </div>
      )}
    </Page>
  );
}

function SchoolLabel({ school }: { school: School }) {
  return (
    <div className="flex items-center gap-3">
      <SchoolLogo school={school} size="md" />
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-2 text-base font-semibold">
          {school.name}
          <TierTag tier={school.tier} />
        </p>
        <p className="mt-0.5 text-[13px] text-muted-foreground">{regionsOf(school).join("、")}</p>
      </div>
    </div>
  );
}

// Wide screens: each school once, with its tier, beside the rows of its colleges.
function SchoolTable({
  schools,
  followed,
  search,
}: {
  schools: School[];
  followed: number[];
  search: string;
}) {
  return (
    <Table
      className="max-lg:hidden"
      head={["学校", "学院", "类型", "所在地", "招生方向"]}
      actions="关注"
    >
      {schools.map((school) =>
        school.colleges.map((college, i) => (
          <Tr key={college.id}>
            {i === 0 && (
              <Td rowSpan={school.colleges.length} className="border-r">
                <span className="inline-flex items-center gap-2.5 font-medium whitespace-nowrap">
                  <SchoolLogo school={school} size="sm" />
                  {school.name}
                  <TierTag tier={school.tier} />
                </span>
              </Td>
            )}
            <Td>
              <span className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1">
                <span>
                  <Link to={`/colleges/${college.id}${search}`} className="link">
                    {college.name}
                  </Link>
                </span>
                <CollegeTags tags={college.tags} />
              </span>
            </Td>
            <Td nowrap>{COLLEGE_KINDS[college.kind] ?? college.kind}</Td>
            <Td nowrap>{college.region}</Td>
            <Td className="text-muted-foreground">
              {college.directions.join("、") || <Missing />}
            </Td>
            <Td nowrap>
              <Follow college={college.id} following={followed.includes(college.id)} />
            </Td>
          </Tr>
        )),
      )}
    </Table>
  );
}

// Phones: each school with its colleges beneath it, each name opening its college.
function Schools({
  schools,
  followed,
  expandAll,
  openSchools,
  filterKey,
  onOpenChange,
  search,
}: {
  schools: School[];
  followed: number[];
  expandAll: boolean;
  openSchools: number[];
  filterKey: string;
  onOpenChange: (schoolId: number, open: boolean) => void;
  search: string;
}) {
  return (
    <div className="space-y-6 lg:hidden">
      {schools.map((school) => {
        const initiallyOpen = expandAll || openSchools.includes(school.id);
        return (
          <SchoolDisclosure
            key={`${school.id}-${filterKey}-${initiallyOpen}`}
            school={school}
            initiallyOpen={initiallyOpen}
            onOpenChange={(open) => onOpenChange(school.id, open)}
          >
            {school.colleges.map((college) => (
              <Row
                key={college.id}
                title={
                  <>
                    <span className="text-[15px] font-medium">
                      <Link to={`/colleges/${college.id}${search}`} className="link">
                        {college.name}
                      </Link>
                    </span>
                    <CollegeTags tags={college.tags} />
                  </>
                }
                meta={
                  // Only what sets a college apart: most are colleges, in their school's one city.
                  (college.kind !== "college" ||
                    regionsOf(school).length > 1 ||
                    college.directions.length > 0) && (
                    <>
                      {college.kind !== "college" && (
                        <span>{COLLEGE_KINDS[college.kind] ?? college.kind}</span>
                      )}
                      {regionsOf(school).length > 1 && <span>{college.region}</span>}
                      {college.directions.length > 0 && (
                        <span>招生方向：{college.directions.join("、")}</span>
                      )}
                    </>
                  )
                }
                side={<Follow college={college.id} following={followed.includes(college.id)} />}
              />
            ))}
          </SchoolDisclosure>
        );
      })}
    </div>
  );
}

function SchoolDisclosure({
  school,
  initiallyOpen,
  onOpenChange,
  children,
}: {
  school: School;
  initiallyOpen: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details
      className="group/school card overflow-hidden"
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        setOpen(next);
        onOpenChange(next);
      }}
    >
      <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3.5 outline-none hover:bg-accent focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring sm:px-5 [&::-webkit-details-marker]:hidden">
        <div className="min-w-0 flex-1">
          <SchoolLabel school={school} />
        </div>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform duration-200 group-open/school:rotate-180" />
      </summary>
      <div className="border-t group-open/school:drop-in">
        <List bare>{children}</List>
      </div>
    </details>
  );
}
