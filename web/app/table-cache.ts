import { hc, type InferResponseType } from "hono/client";
import type { ApiType } from "../server/app.ts";
import { readApi, readIfMember } from "./api.ts";

type Api = ReturnType<typeof hc<ApiType>>;
type TableData = InferResponseType<Api["programs"]["$get"], 200>;
type Subscriptions = InferResponseType<Api["me"]["subscriptions"]["$get"], 200>;
type Applications = InferResponseType<Api["me"]["applications"]["$get"], 200>;
type Expected = InferResponseType<Api["programs"]["expected"]["$get"], 200>;

// The programs one subscribes to, for 已订阅 on their cards; none for guests and frozen accounts.
export async function subscribedTo(api: Api) {
  const subscriptions = await readIfMember<Subscriptions>(await api.me.subscriptions.$get());
  return subscriptions?.programs.map((p) => p.id) ?? [];
}

// One's records of applying, by program, for its page to change it and the note; none for guests
// and frozen accounts.
export async function applicationsOf(api: Api) {
  const mine = await readIfMember<Applications>(await api.me.applications.$get({ query: {} }));
  return Object.fromEntries(
    (mine?.applications ?? []).map(({ program, stage, note }) => [program.id, { stage, note }]),
  );
}

// The cards show only how far each went, not the notes.
export async function stagesOf(api: Api) {
  return Object.fromEntries(
    Object.entries(await applicationsOf(api)).map(([id, { stage }]) => [id, stage]),
  );
}

// What the cohort may put out next, for the table without filters (design §9.5).
export async function expectedIn(api: Api, cohort: string) {
  return (await readApi<Expected>(await api.programs.expected.$get({ query: { cohort } })))
    .expected;
}

// The browser keeps the whole cohort and filters, sorts and pages it itself (design §14). It asks
// again for another cohort, after a while, or once one's own subscriptions or records of applying
// changed, which show on the cards; the server answers 304 while nothing changed.
let kept: {
  cohort: string;
  at: number;
  table: TableData;
  subscribed: number[];
  stages: Awaited<ReturnType<typeof stagesOf>>;
  expected: Awaited<ReturnType<typeof expectedIn>>;
} | null = null;
const KEEP_MS = 5 * 60_000;

export async function keptTable(cohort: string, now: number) {
  if (kept?.cohort !== cohort || now - kept.at > KEEP_MS) {
    const api = hc<ApiType>("/api/v1");
    const table = await readApi<TableData>(await api.programs.$get({ query: { cohort } }));
    const [subscribed, stages, expected] = await Promise.all([
      subscribedTo(api),
      stagesOf(api),
      expectedIn(api, cohort),
    ]);
    kept = { cohort, at: now, table, subscribed, stages, expected };
  }
  return kept;
}

export function forgetTable() {
  kept = null;
}
