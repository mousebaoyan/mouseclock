import type { InferResponseType } from "hono/client";
import { data, Form, Link, redirect, useNavigation } from "react-router";
import { formText } from "../admin.server.ts";
import { apiContext, type createApi } from "../api.server.ts";
import { readApi } from "../api.ts";
import { Field, FormMessage } from "../components/form.tsx";
import { List, Row } from "../components/list.tsx";
import { Panel } from "../components/page.tsx";
import { Tag } from "../components/tags.tsx";
import { DateTime } from "../components/time.tsx";
import { CopyButton } from "../components/copy-button.tsx";
import { Downloads } from "../components/downloads.tsx";
import { Button, buttonVariants } from "../components/ui/button.tsx";
import { cohortChoices, currentCohort } from "../time.ts";
import { SCOPES } from "../../server/platform/access.ts";
import type { Route } from "./+types/me-agent.ts";

type Api = ReturnType<typeof createApi>;
type Tokens = InferResponseType<Api["me"]["tokens"]["$get"], 200>;
type Token = Tokens["tokens"][number];

const SCOPE_LABELS = {
  read: { label: "只读", hint: "查询项目，查看自己的订阅、报名和消息", color: "gray" },
  personal: {
    label: "只读和个人操作",
    hint: "还可以代你订阅、关注、记录报名，提交反馈和修改申请",
    color: "blue",
  },
} as const;

export function meta() {
  return [{ title: "Agent · 我的 · 鼠钟" }];
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const tokens = await readApi<Tokens>(await context.get(apiContext).me.tokens.$get());
  const url = new URL(request.url);
  return {
    ...tokens,
    revoking: Number(url.searchParams.get("revoke")),
    origin: url.origin,
    cohorts: cohortChoices(currentCohort(new Date())),
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  const api = context.get(apiContext).me.tokens;
  const form = await request.formData();
  if (formText(form, "intent") === "revoke") {
    const res = await api[":id"].$delete({ param: { id: formText(form, "id") } });
    if (res.status !== 204) {
      return data({ error: (await res.json()).error.message, name: "" }, res.status);
    }
    return redirect("/me/agent");
  }
  const name = formText(form, "name");
  const scope = SCOPES.find((s) => s === formText(form, "scope"));
  if (!scope) throw data("不支持的操作", { status: 400 });
  const res = await api.$post({ json: { name, scope } });
  if (res.status !== 201) {
    return data({ error: (await res.json()).error.message, name }, res.status);
  }
  return { token: (await res.json()).token, name };
}

// Personal tokens for one's own Agent, and downloading the cohorts (design §13).
export default function Agent({ loaderData, actionData }: Route.ComponentProps) {
  const { tokens, limit, unused_days, revoking, origin, cohorts } = loaderData;
  const busy = useNavigation().state !== "idle";
  const made = actionData && "token" in actionData ? actionData : null;
  // Connecting an Agent, the token filled in (design §13).
  const setups = made
    ? [
        {
          label: "Claude Code：在终端中运行",
          text: `claude mcp add --transport http --scope user mouseclock ${origin}/mcp --header "Authorization: Bearer ${made.token}"`,
        },
        {
          label: "Codex：添加到 ~/.codex/config.toml",
          text: `[mcp_servers.mouseclock]\nurl = "${origin}/mcp"\nhttp_headers = { Authorization = "Bearer ${made.token}" }`,
        },
        {
          label: "其他 Agent：将以下内容发送给它",
          text: `请先读 ${origin}/llms.txt 了解鼠钟。它的 MCP 地址是 ${origin}/mcp，调用 MCP 和接口时都带上请求头 Authorization: Bearer ${made.token}`,
        },
      ]
    : [];
  return (
    <div className="space-y-5">
      <Panel
        title="个人令牌"
        help="让你的 Agent（Codex、Claude Code 等）代你查询项目、订阅和记录报名。令牌代表你本人，请勿提供给他人"
      >
        <div className="space-y-4">
          <FormMessage error={actionData && "error" in actionData ? actionData.error : undefined} />
          {made && (
            <div className="space-y-2 rounded-xl bg-success/8 p-3 text-[13px]">
              <p className="text-success">
                已生成「{made.name}
                」的令牌，仅显示这一次，请立即复制。令牌代表你本人，请勿提供给他人
              </p>
              <div className="flex gap-2">
                <input
                  readOnly
                  value={made.token}
                  aria-label="新令牌"
                  onFocus={(event) => event.currentTarget.select()}
                  className="field min-w-0 flex-1 font-mono text-xs"
                />
                <CopyButton text={made.token} />
              </div>
              {setups.map(({ label, text }) => (
                <div key={label} className="space-y-1.5 pt-1">
                  <p className="text-muted-foreground">{label}</p>
                  <div className="flex items-start gap-2">
                    <textarea
                      readOnly
                      rows={3}
                      value={text}
                      aria-label={label}
                      onFocus={(event) => event.currentTarget.select()}
                      className="field min-w-0 flex-1 resize-none font-mono text-xs"
                    />
                    <CopyButton text={text} />
                  </div>
                </div>
              ))}
            </div>
          )}
          {/* A new key once a token is made, so the name typed for it is cleared. */}
          <Form key={made?.token} method="post" className="space-y-3">
            <Field label="名称" hint="使用该令牌的 Agent，例如「我的 Codex」">
              <input
                name="name"
                required
                maxLength={50}
                defaultValue={made ? "" : actionData?.name}
                className="field"
              />
            </Field>
            <fieldset className="space-y-1.5">
              <legend className="mb-1.5 text-[13px] font-medium">权限</legend>
              {SCOPES.map((scope) => (
                <label key={scope} className="flex items-baseline gap-2 text-[13px]">
                  <input
                    type="radio"
                    name="scope"
                    value={scope}
                    defaultChecked={scope === "read"}
                    className="accent-primary"
                  />
                  <span>
                    {SCOPE_LABELS[scope].label}
                    <span className="ml-2 text-muted-foreground">{SCOPE_LABELS[scope].hint}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            <Button disabled={busy}>生成令牌</Button>
          </Form>
          <p className="text-[13px] text-muted-foreground">
            直接修改、审核和管理只能由你本人在网页上操作。每人最多 {limit} 个令牌，{unused_days}{" "}
            天未使用的自动失效
          </p>
        </div>
      </Panel>
      <Panel title="我的令牌" flush>
        {tokens.length === 0 ? (
          <p className="px-4 py-6 text-center text-[13px] text-muted-foreground">暂无令牌</p>
        ) : (
          <List bare>
            {tokens.map((token) => (
              <Row
                key={token.id}
                title={
                  <>
                    <span className="font-medium">{token.name}</span>
                    <Tag color={SCOPE_LABELS[token.scope].color}>
                      {SCOPE_LABELS[token.scope].label}
                    </Tag>
                  </>
                }
                meta={
                  <>
                    <span>
                      生成于 <DateTime value={token.created_at} />
                    </span>
                    <span>
                      {token.last_used_at === null ? (
                        "未使用"
                      ) : (
                        <>
                          最近使用 <DateTime value={token.last_used_at} />
                        </>
                      )}
                    </span>
                  </>
                }
                side={<Revoke token={token} revoking={revoking} busy={busy} />}
              />
            ))}
          </List>
        )}
      </Panel>
      <Panel title="下载项目" help="下载一届的全部项目，Agent 也可以使用令牌通过接口下载">
        <div className="space-y-2">
          {cohorts.map((cohort) => (
            <Downloads key={cohort} cohort={cohort} />
          ))}
        </div>
      </Panel>
    </div>
  );
}

// 作废 asks again on the same row before it revokes.
function Revoke({ token, revoking, busy }: { token: Token; revoking: number; busy: boolean }) {
  return revoking === token.id ? (
    <Form method="post" className="inline-flex items-center gap-1.5">
      <input type="hidden" name="intent" value="revoke" />
      <input type="hidden" name="id" value={token.id} />
      <Button size="xs" variant="destructive" disabled={busy}>
        确认作废
      </Button>
      <Link to="/me/agent" className={buttonVariants({ variant: "outline", size: "xs" })}>
        取消
      </Link>
    </Form>
  ) : (
    <Link
      to={`?revoke=${token.id}`}
      title="作废后，使用该令牌的 Agent 将立即无法访问"
      className={buttonVariants({
        variant: "outline",
        size: "xs",
        className: "text-destructive hover:text-destructive",
      })}
    >
      作废
    </Link>
  );
}
