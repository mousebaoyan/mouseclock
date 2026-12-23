import { createRoute, z } from "@hono/zod-openapi";
import {
  authorize,
  createRouter,
  errorResponse,
  IdParam,
  Int,
  named,
  Page,
  PageParams,
  UnixSeconds,
  json,
} from "../../platform/http.ts";
import { TableProgram } from "../programs/schemas.ts";
import {
  dropShown,
  emailRules,
  emailSettings,
  saveEmailRules,
  saveEmailSettings,
  TEST_EMAIL,
} from "./email.ts";
import { EMAIL_RULES, KINDS, MESSAGE_KINDS } from "./kinds.ts";
import { listMailAccounts, saveMailAccounts, testMailAccounts } from "./mailer.ts";
import { listMessages, markSeen } from "./messages.ts";
import { clearClosed, listSubscriptions, subscribe, unsubscribe } from "./subscriptions.ts";

const Kind = z.enum(KINDS);
const Rule = z.enum(EMAIL_RULES).openapi({ description: "默认发、默认不发、不发" });

const Message = z
  .object({
    id: Int,
    kind: z.string(),
    title: z.string(),
    body: z.string(),
    link: z.string().openapi({ description: "站内的路径，比如 /programs/12" }),
    programs: z.array(Int).openapi({ description: "说的是哪几个项目" }),
    created_at: UnixSeconds,
    seen: z.boolean().openapi({ description: "这次打开之前看过没有；没看过的标「新」" }),
  })
  .openapi("Message");

// Some messages by themselves.
const Some = z.strictObject({ ids: z.array(Int).min(1).max(100) });

const EmailSettings = z
  .object({
    receives: z.boolean().openapi({ description: "能不能收邮件：没有 QQ 号的收不到" }),
    kinds: z.array(
      z.object({
        kind: Kind,
        label: z.string(),
        enabled: z.boolean(),
        default_enabled: z.boolean().openapi({ description: "站长的默认" }),
      }),
    ),
  })
  .openapi("EmailSettings");

const MailAccount = z.object({
  host: z.string(named("SMTP 服务器")).trim().min(1).max(200),
  port: z.number(named("端口")).int().min(1).max(65535),
  username: z.string(named("邮箱")).trim().min(1).max(200),
});

const signedIn = {
  401: errorResponse("没有登录"),
  403: errorResponse("账号已冻结"),
};

const ownerOnly = {
  401: errorResponse("没有登录"),
  403: errorResponse("只有站长能操作"),
};

export const remindersRoutes = createRouter()
  .openapi(
    createRoute({
      method: "get",
      path: "/messages",
      summary: "自己的消息",
      description: "最新的在前，分页（总体设计 §11.1）。",
      request: { query: PageParams },
      responses: {
        200: { description: "消息", content: json(Page(Message)) },
        400: errorResponse("分页参数有误"),
        ...signedIn,
      },
    }),
    async (c) => {
      const { id } = authorize(c, "read");
      return c.json(await listMessages(id, c.req.valid("query")), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/messages/seen",
      summary: "标成看过了",
      description:
        "up_to：这一条和更早的标成看过了。消息页打开后，用页上最新的那条调，之后才到的不受影响。ids：只标这几条，鼠兜点开一条标一条用。",
      request: {
        body: {
          required: true,
          content: json(z.union([z.strictObject({ up_to: Int }), Some])),
        },
      },
      responses: {
        204: { description: "已标记" },
        400: errorResponse("请求格式有误"),
        ...signedIn,
      },
    }),
    async (c) => {
      const { id } = authorize(c, "read");
      await markSeen(id, c.req.valid("json"));
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/messages/shown",
      summary: "手机上已经弹出了通知",
      description:
        "鼠兜用（总体设计 §11.6）。ids 是弹出的这几条，还在等手机的邮件不再发。不标成看过。",
      request: { body: { required: true, content: json(Some) } },
      responses: {
        204: { description: "已记下" },
        400: errorResponse("请求格式有误"),
        ...signedIn,
      },
    }),
    async (c) => {
      const { id } = authorize(c, "read");
      await dropShown(id, c.req.valid("json").ids);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/me/email-settings",
      summary: "邮件提醒",
      description:
        "每类消息发不发邮件；站长定成不发的不列，没动过的跟着站长的默认（总体设计 §11.2）。",
      responses: {
        200: { description: "各类的开关", content: json(EmailSettings) },
        ...signedIn,
      },
    }),
    async (c) => {
      const { id } = authorize(c, "read");
      return c.json(await emailSettings(id), 200);
    },
  )
  .openapi(
    createRoute({
      method: "patch",
      path: "/me/email-settings",
      summary: "改邮件提醒",
      description: "只改给出的几类；改过的从此按自己的，不再跟着站长的默认。",
      request: {
        body: { required: true, content: json(z.partialRecord(Kind, z.boolean())) },
      },
      responses: {
        200: { description: "改后的开关", content: json(EmailSettings) },
        400: errorResponse("请求格式有误"),
        ...signedIn,
      },
    }),
    async (c) => {
      const { id } = authorize(c, "read");
      await saveEmailSettings(id, c.req.valid("json"));
      return c.json(await emailSettings(id), 200);
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/programs/{id}/subscription",
      summary: "订阅项目",
      description:
        "订阅过的照样返回 204。订阅时已过提醒的时候、还没截止的，马上来一条「快截止了」（总体设计 §11.3）。",
      request: { params: IdParam },
      responses: {
        204: { description: "已订阅" },
        400: errorResponse("编号的格式有误"),
        ...signedIn,
        404: errorResponse("项目不存在"),
        409: errorResponse("订阅数已到上限"),
      },
    }),
    async (c) => {
      const { id } = authorize(c, "read", "personal");
      await subscribe(id, c.req.valid("param").id);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "delete",
      path: "/programs/{id}/subscription",
      summary: "取消订阅",
      request: { params: IdParam },
      responses: {
        204: { description: "已取消，没订阅过的也一样" },
        400: errorResponse("编号的格式有误"),
        ...signedIn,
      },
    }),
    async (c) => {
      const { id } = authorize(c, "read", "personal");
      await unsubscribe(id, c.req.valid("param").id);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/me/subscriptions",
      summary: "自己的订阅",
      description: "订阅的项目，还没截止的按截止排在前，截止了的在后；以及最多能订几个。",
      responses: {
        200: {
          description: "订阅",
          content: json(
            z
              .object({
                limit: Int.openapi({ description: "最多同时订阅几个，截止了的也算" }),
                programs: z.array(TableProgram),
              })
              .openapi("Subscriptions"),
          ),
        },
        ...signedIn,
      },
    }),
    async (c) => {
      const { id } = authorize(c, "read");
      return c.json(await listSubscriptions(id), 200);
    },
  )
  .openapi(
    createRoute({
      method: "delete",
      path: "/me/subscriptions/closed",
      summary: "取消全部已截止的订阅",
      responses: {
        204: { description: "已取消" },
        ...signedIn,
      },
    }),
    async (c) => {
      const { id } = authorize(c, "read");
      await clearClosed(id);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/admin/email-rules",
      summary: "邮件规则",
      description: "每类消息的邮件规则；站长没设过的是这一类的默认。",
      responses: {
        200: {
          description: "各类的规则",
          content: json(z.array(z.object({ kind: Kind, label: z.string(), rule: Rule }))),
        },
        ...ownerOnly,
      },
    }),
    async (c) => {
      authorize(c, "owner");
      const rules = await emailRules();
      return c.json(
        rules.map(({ kind, rule }) => ({
          kind,
          label: MESSAGE_KINDS[kind].label,
          rule,
        })),
        200,
      );
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/admin/email-rules",
      summary: "设定邮件规则",
      description: "只改给出的几类，记进操作日志。",
      request: {
        body: { required: true, content: json(z.partialRecord(Kind, Rule)) },
      },
      responses: {
        204: { description: "已保存" },
        400: errorResponse("请求格式有误"),
        ...ownerOnly,
      },
    }),
    async (c) => {
      const { id } = authorize(c, "owner");
      await saveEmailRules({ user_id: id, via: "web" }, c.req.valid("json"));
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/admin/mail-accounts",
      summary: "发信邮箱",
      description: "按使用的顺序；密码不返回。",
      responses: {
        200: { description: "发信邮箱", content: json(z.array(MailAccount)) },
        ...ownerOnly,
      },
    }),
    async (c) => {
      authorize(c, "owner");
      return c.json(await listMailAccounts(), 200);
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/admin/mail-accounts",
      summary: "保存发信邮箱",
      description:
        "按顺序整个替换。没填密码的沿用这个邮箱原来的密码，新邮箱必须填。记进操作日志，密码不记。",
      request: {
        body: {
          required: true,
          content: json(
            z.strictObject({
              accounts: z
                .array(
                  MailAccount.extend({
                    password: z.string(named("密码")).min(1).max(200).optional(),
                  }),
                )
                .max(10)
                .refine(
                  (accounts) => new Set(accounts.map((a) => a.username)).size === accounts.length,
                  "同一个邮箱只能填一次",
                ),
            }),
          ),
        },
      },
      responses: {
        204: { description: "已保存" },
        400: errorResponse("请求格式有误，或新邮箱没填密码"),
        ...ownerOnly,
      },
    }),
    async (c) => {
      const { id } = authorize(c, "owner");
      await saveMailAccounts({ user_id: id, via: "web" }, c.req.valid("json").accounts);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/admin/mail-accounts/test",
      summary: "试发邮件",
      description: "每个发信邮箱各给 `QQ号@qq.com` 发一封，返回各自成没成。只发给站长自己的邮箱。",
      request: {
        body: {
          required: true,
          content: json(z.strictObject({ qq: z.string(named("QQ 号")).regex(/^[1-9]\d{4,11}$/) })),
        },
      },
      responses: {
        200: {
          description: "各个邮箱的结果",
          content: json(
            z.array(
              z.object({
                username: z.string(),
                error: z.string().nullable().openapi({ description: "为空是发出去了" }),
              }),
            ),
          ),
        },
        400: errorResponse("QQ 号的格式不对"),
        ...ownerOnly,
        409: errorResponse("还没有配置发信邮箱"),
      },
    }),
    async (c) => {
      authorize(c, "owner");
      return c.json(await testMailAccounts(`${c.req.valid("json").qq}@qq.com`, TEST_EMAIL), 200);
    },
  );
