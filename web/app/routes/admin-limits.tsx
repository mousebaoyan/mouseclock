import type { InferResponseType } from "hono/client";
import { apiContext, type createApi } from "../api.server.ts";
import { readApi } from "../api.ts";
import { List, Row } from "../components/list.tsx";
import { Page, Panel } from "../components/page.tsx";
import { Pagination } from "../components/pagination.tsx";
import { Tag } from "../components/tags.tsx";
import { ClockTime, DateTime } from "../components/time.tsx";
import { Segmented } from "../components/ui/segmented.tsx";
import { UserAvatar } from "../components/user-avatar.tsx";
import type { Route } from "./+types/admin-limits.ts";

type Hits = InferResponseType<ReturnType<typeof createApi>["admin"]["limit-hits"]["$get"], 200>;
type Hit = Hits["items"][number];

const RULES: Record<Hit["rule"], string> = {
  guest: "访问过于频繁",
  guests: "合计访问过多",
  login: "登录过于频繁",
  member: "访问过于频繁",
  write: "提交过于频繁",
  agent: "令牌请求过于频繁",
  export: "数据下载过于频繁",
  files: "附件下载过多",
  busy: "一天内访问过多",
};

const WHO = [
  { value: undefined, label: "全部" },
  { value: "member", label: "成员" },
  { value: "guest", label: "访客" },
] as const;

export function meta() {
  return [{ title: "异常访问 · 鼠钟" }];
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const params = new URL(request.url).searchParams;
  const who = WHO.find(({ value }) => value === (params.get("who") ?? undefined))?.value;
  const hits = await readApi<Hits>(
    await context.get(apiContext).admin["limit-hits"].$get({
      query: {
        who,
        page: params.get("page") ?? undefined,
        per_page: params.get("per_page") ?? undefined,
      },
    }),
  );
  return { hits, who };
}

// Who went past a limit, or asked for far more in a day than people do (design §15).
export default function Limits({ loaderData }: Route.ComponentProps) {
  const { hits, who } = loaderData;
  return (
    <Page title="异常访问" hideTitle>
      <Panel
        title="异常访问"
        help="列出超过访问上限，或一天内访问过多的成员和访客。如需封禁成员，请前往其鼠洞主页"
        actions={
          <Segmented
            label="对象"
            items={WHO.map(({ value, label }) => ({
              to: value ? `?who=${value}` : "?",
              label,
              on: value === who,
            }))}
          />
        }
        flush
      >
        {hits.items.length === 0 ? (
          <p className="px-4 py-6 text-center text-[13px] text-muted-foreground">暂无异常访问</p>
        ) : (
          <>
            <List bare>
              {hits.items.map((hit) => (
                <Row
                  key={hit.id}
                  title={
                    <>
                      <Who hit={hit} />
                      <Tag color={hit.rule === "busy" ? "gray" : "amber"}>{RULES[hit.rule]}</Tag>
                    </>
                  }
                  meta={
                    <>
                      <span>
                        <DateTime value={hit.first_at} />
                        {hit.last_at - hit.first_at >= 60 && (
                          <>
                            {" "}
                            至 <ClockTime value={hit.last_at} />
                          </>
                        )}
                      </span>
                      {hit.user && hit.ip && <span className="tabular-nums">{hit.ip}</span>}
                    </>
                  }
                  side={
                    <span className="text-sm tabular-nums">
                      {hit.rule === "busy" ? "访问" : "拒绝"} {hit.times} 次
                    </span>
                  }
                >
                  {hit.path !== null && (
                    <p className="mt-1.5 text-xs break-all text-muted-foreground">
                      {hit.path}
                      <br />
                      {hit.user_agent}
                    </p>
                  )}
                </Row>
              ))}
            </List>
            <div className="px-4 pb-4 empty:hidden sm:px-5">
              <Pagination total={hits.total} page={hits.page} perPage={hits.per_page} />
            </div>
          </>
        )}
      </Panel>
    </Page>
  );
}

function Who({ hit: { user, ip } }: { hit: Hit }) {
  if (!user) {
    return <span className="font-medium tabular-nums">{ip === null ? "全部访客" : ip}</span>;
  }
  return (
    <span className="flex min-w-0 items-center gap-2">
      <UserAvatar user={user} className="size-7" />
      <a href={user.url} className="link font-medium">
        {user.display_name}
      </a>
    </span>
  );
}
