// The kinds of message (design §11.1): each one's name, whether it goes by email until the owner
// says otherwise (§11.2), and why the member gets it, for the foot of the email. A feature that
// sends a new kind adds it here and to the table in the design.
export const MESSAGE_KINDS = {
  deadline_soon: { label: "即将截止", email: "default_on", why: "你订阅了这个项目" },
  deadline_changed: { label: "截止时间变更", email: "default_on", why: "你订阅了这个项目" },
  college_news: { label: "学院有新通知", email: "default_on", why: "你关注了这个学院" },
  inclusion_result: {
    label: "求收录有结果",
    email: "default_on",
    why: "你提交过求收录、同求过或关注了这个学院",
  },
  feedback_result: { label: "反馈有结果", email: "default_off", why: "你提交过这条反馈" },
} as const satisfies Record<string, { label: string; email: EmailRule; why: string }>;

export type MessageKind = keyof typeof MESSAGE_KINDS;

export const EMAIL_RULES = ["default_on", "default_off", "never"] as const;
export type EmailRule = (typeof EMAIL_RULES)[number];

export function isKind(value: string): value is MessageKind {
  return Object.hasOwn(MESSAGE_KINDS, value);
}

export const KINDS = Object.keys(MESSAGE_KINDS).filter(isKind);
