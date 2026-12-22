import type { InferResponseType } from "hono/client";
import { data, Form, useNavigation, useRouteLoaderData } from "react-router";
import { cn } from "cn";
import { attachmentFailureText } from "~/components/crawl";
import { FormMessage } from "~/components/form";
import { ExternalLink } from "~/components/icons";
import { Page, Panel } from "~/components/page";
import { DateTime } from "~/components/time";
import { Button, buttonVariants } from "~/components/ui/button";
import { apiContext, type createApi } from "../api.server.ts";
import { readApi } from "../api.ts";
import type { loader as rootLoader } from "../root.tsx";
import type { Route } from "./+types/snapshot.ts";

type Snapshot = InferResponseType<ReturnType<typeof createApi>["snapshots"][":id"]["$get"], 200>;

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: `快照 · ${loaderData.snapshot.notice.title} · 鼠钟` }];
}

export async function loader({ params, context }: Route.LoaderArgs) {
  const snapshot = await readApi<Snapshot>(
    await context.get(apiContext).snapshots[":id"].$get({ param: { id: params.id } }),
  );
  return { snapshot };
}

// What was fetched stays as it was, so nothing done on a page showing it asks for it again.
export function shouldRevalidate() {
  return false;
}

// Has it extracted again.
export async function action({ params, context }: Route.ActionArgs) {
  const res = await context
    .get(apiContext)
    .snapshots[":id"].extraction.$post({ param: { id: params.id } });
  if (res.status !== 204) {
    return data({ error: (await res.json()).error.message, saved: false }, res.status);
  }
  return data({ error: undefined, saved: true });
}

export default function SnapshotPage({ loaderData, actionData }: Route.ComponentProps) {
  const { snapshot } = loaderData;
  const { notice } = snapshot;
  const me = useRouteLoaderData<typeof rootLoader>("root")?.me;
  return (
    <Page
      title={notice.title}
      crumbs={[{ to: "/", label: "项目总表" }]}
      meta={
        <>
          通知快照，抓取于 <DateTime value={snapshot.fetched_at} />
        </>
      }
      actions={
        <a
          href={notice.url}
          target="_blank"
          rel="nofollow noopener"
          className={buttonVariants({ variant: "outline" })}
        >
          打开原文
          <ExternalLink />
        </a>
      }
    >
      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <article
          className="snapshot card min-w-0 p-5 text-sm sm:p-7"
          // Sanitized on the server against an allowlist (programs/sanitize.ts).
          dangerouslySetInnerHTML={{ __html: snapshot.html }}
        />
        <aside className="space-y-4 lg:sticky lg:top-20">
          <Panel title="关于快照">
            <p className="text-[13px] leading-relaxed text-muted-foreground">
              快照仅保留原文的文字、表格和链接，不含图片与样式
            </p>
            {me?.can.admin && <ExtractAgain result={actionData} />}
            {notice.removed && (
              <p className="mt-3 rounded-xl bg-warning/8 px-3.5 py-2.5 text-[13px] text-warning">
                原文已被删除
              </p>
            )}
          </Panel>
          {snapshot.attachments.length > 0 && (
            <Panel title="附件" flush>
              <ul className="divide-y text-[13px]">
                {snapshot.attachments.map((attachment) => (
                  <li key={attachment.position} className="px-4 py-2.5">
                    {attachment.size === null ? (
                      attachment.name
                    ) : (
                      <a
                        href={`/api/v1/snapshots/${snapshot.id}/attachments/${attachment.position}`}
                        download
                        className="link break-all"
                      >
                        {attachment.name}
                      </a>
                    )}
                    <span
                      className={cn(
                        "block text-xs",
                        attachment.failure ? "text-warning" : "text-muted-foreground",
                      )}
                    >
                      {attachment.failure
                        ? `${attachmentFailureText(attachment.failure, attachment.detail)}，文字未收入快照`
                        : attachment.size === null
                          ? "未保存文件"
                          : size(attachment.size)}
                    </span>
                  </li>
                ))}
              </ul>
            </Panel>
          )}
        </aside>
      </div>
    </Page>
  );
}

// For an admin, when what was extracted from it is wrong, or extracting it failed (design §8.2).
function ExtractAgain({ result }: { result?: { error?: string; saved: boolean } }) {
  const busy = useNavigation().state !== "idle";
  return (
    <Form method="post" preventScrollReset className="mt-3 space-y-3">
      <Button size="sm" variant="outline" disabled={busy || result?.saved}>
        重新抽取
      </Button>
      <FormMessage error={result?.error} saved={result?.saved && "已排队，抽取完成后更新项目"} />
    </Form>
  );
}

function size(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
