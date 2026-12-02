import type { InferResponseType } from "hono/client";
import { Link, useSearchParams, type ShouldRevalidateFunctionArgs } from "react-router";
import { ChipGroup, FilterBar, SearchBox, useFilters } from "~/components/filters";
import { CollegeDirectory } from "~/components/college-directory";
import { Empty, Page } from "~/components/page";
import { TIER_FILTERS } from "~/tiers";
import { MultiSelect } from "~/components/ui/select";
import { apiContext, type createApi } from "../api.server.ts";
import { readApi, readIfMember } from "../api.ts";
import { collegeView } from "../college-list.ts";
import { schoolInitial } from "../college-index.server.ts";
import { currentCohort } from "../time.ts";
import type { Route } from "./+types/colleges.ts";

type Api = ReturnType<typeof createApi>;
type CollegeList = InferResponseType<Api["colleges"]["$get"], 200>;
type Follows = InferResponseType<Api["me"]["follows"]["$get"], 200>;

export function meta() {
  return [{ title: "院校清单 · 鼠钟" }, { name: "description", content: "鼠钟收录的学校与学院" }];
}

// Every school, a few kilobytes compressed, and the colleges one follows. The page filters,
// searches them itself (college-list.ts), at once, as the table does (design §14).
export async function loader({ context }: Route.LoaderArgs) {
  const api = context.get(apiContext);
  const query = { cohort: String(currentCohort(new Date())) };
  const [{ schools }, follows] = await Promise.all([
    api.colleges.$get().then(readApi<CollegeList>),
    api.me.follows.$get({ query }).then(readIfMember<Follows>),
  ]);
  return {
    schools: schools.map((school) => ({ ...school, initial: schoolInitial(school.name) })),
    followed: follows?.follows.map((f) => f.college.id) ?? [],
  };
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
  const [params] = useSearchParams();
  const { followed } = loaderData;
  const { schools, groups, total, colleges, filters, counts, regions, directions, tags } =
    collegeView(loaderData.schools, params);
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
        clear={filtered ? "?" : null}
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
          <CollegeDirectory groups={groups} followed={followed} />
        </div>
      )}
    </Page>
  );
}
