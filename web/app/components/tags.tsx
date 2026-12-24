import type { z } from "@hono/zod-openapi";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { cn } from "cn";
import { Check } from "~/components/icons";
import { KIND_LABELS } from "../../server/modules/programs/kinds.ts";
import type { Kind, Role, Stage } from "../../server/modules/programs/schemas.ts";
import type { ShownTags } from "../../server/modules/schools/schemas.ts";
import { TAG_THRESHOLD, type TAG_COLORS } from "../../server/modules/schools/tag-rules.ts";
import type { RequestStatus } from "../../server/modules/inclusion/schemas.ts";
import { TIERS } from "../tiers.ts";
import type { Status } from "../../server/modules/programs/time.ts";

// Tags tell tiers, kinds and statuses apart at a glance: text in a hue on a light wash of it
// (app.css).
const COLORS = {
  red: "text-tag-red",
  orange: "text-tag-orange",
  amber: "text-tag-amber",
  green: "text-tag-green",
  teal: "text-tag-teal",
  sky: "text-tag-sky",
  blue: "text-tag-blue",
  violet: "text-tag-violet",
  pink: "text-tag-pink",
  gray: "text-tag-gray",
} satisfies Record<(typeof TAG_COLORS)[number], string>;
export type TagColor = keyof typeof COLORS;

export function Tag({
  color,
  className,
  children,
}: {
  color: TagColor;
  className?: string;
  children: ReactNode;
}) {
  return <span className={cn("tag", COLORS[color], className)}>{children}</span>;
}

// A chip of something that has a hue, such as a kind or a tier: its words in the hue, as on its
// tag, and once picked filled with the hue as the tag is; one without takes the tonal colour.
export function chipOf(on: boolean, color?: TagColor) {
  return cn("chip", color && COLORS[color], on && (color ? "tinted" : "selected"));
}

// One of a filter's choices, any number of which can be picked, as a link that picks or unpicks
// it: the address holds the filters, so a link shares them. `count` says how many it would show.
export function Chip({
  to,
  on,
  color,
  count,
  children,
}: {
  to: string;
  on: boolean;
  color?: TagColor;
  count?: number;
  children: ReactNode;
}) {
  return (
    <Link to={to} replace preventScrollReset className={cn(chipOf(on, color), on && "pl-2")}>
      {on && <Check aria-label="已选" className="size-4" />}
      {children}
      {count !== undefined && (
        <span className="ml-0.5 text-xs font-normal tabular-nums">{count}</span>
      )}
    </Link>
  );
}

// The tags put on a college (design §9.3), each in its preset's hue with how many put it on;
// those too few put on to count as the college's are only outlined. The words keep their full
// hue either way, so they stay readable.
export function CollegeTags({ tags }: { tags: z.infer<typeof ShownTags> }) {
  return tags.map((tag) => (
    <Tag
      key={tag.name}
      color={tag.color}
      className={cn(
        "h-auto min-h-5 max-w-full gap-1 whitespace-normal wrap-anywhere",
        tag.count < TAG_THRESHOLD && "border border-dashed border-current/40 bg-transparent",
      )}
    >
      {tag.name}
      <span className="shrink-0 font-normal tabular-nums">{tag.count}</span>
    </Tag>
  ));
}

export function TierTag({ tier }: { tier: string | null }) {
  const found = TIERS.find((item) => item.value === tier);
  return found ? <Tag color={found.color}>{found.label}</Tag> : null;
}

// What a college is to its school.
export const COLLEGE_KINDS: Partial<Record<string, string>> = {
  college: "学院",
  institute: "研究所",
  graduate_school: "研究生院",
};

export const PROGRAM_KINDS: Record<Kind, { label: string; color: TagColor }> = {
  winter_camp: { label: KIND_LABELS.winter_camp, color: "sky" },
  summer_camp: { label: KIND_LABELS.summer_camp, color: "orange" },
  pre_recommendation: { label: KIND_LABELS.pre_recommendation, color: "pink" },
  september_round: { label: KIND_LABELS.september_round, color: "amber" },
};

export function KindTag({ kind }: { kind: Kind }) {
  return <Tag color={PROGRAM_KINDS[kind].color}>{PROGRAM_KINDS[kind].label}</Tag>;
}

// Where an ask for a college is (design §10.1).
export const REQUEST_STATUSES: Record<RequestStatus, string> = {
  queued: "排队中",
  onboarding: "接入中",
  included: "已收录",
  unavailable: "暂时无法抓取",
};

// How far one's application went (design §9.4), in the order the stages are offered.
export const STAGES: Record<Stage, { label: string; color: TagColor }> = {
  want: { label: "想报", color: "violet" },
  applied: { label: "已报名", color: "blue" },
  submitted: { label: "已交材料", color: "sky" },
  admitted: { label: "入营", color: "teal" },
  excellent: { label: "优营", color: "green" },
  failed: { label: "未通过", color: "red" },
  gave_up: { label: "放弃", color: "gray" },
};

export function StageTag({ stage }: { stage: Stage }) {
  return <Tag color={STAGES[stage].color}>{STAGES[stage].label}</Tag>;
}

export const STATUS_COLORS: Record<Status, TagColor> = {
  upcoming: "blue",
  open: "green",
  closed: "gray",
};

// What a notice was to a program (design §8.2).
const ROLES: Record<Role, { label: string; color: TagColor }> = {
  call: { label: "招生通知", color: "blue" },
  update: { label: "补充通知", color: "amber" },
  result: { label: "名单公示", color: "violet" },
};

export function RoleTag({ role }: { role: Role }) {
  return <Tag color={ROLES[role].color}>{ROLES[role].label}</Tag>;
}
