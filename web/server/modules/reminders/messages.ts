import type { Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import { db, pageOf } from "../../platform/db.ts";
import { unix } from "../../platform/http.ts";
import { tellNews } from "../accounts/mousehole.ts";
import { mayEmail, queueEmails } from "./email.ts";
import type { MessageKind } from "./kinds.ts";

// Messages on the site (design §11.1). Other modules send them with sendMessages, in the
// transaction that causes them, so a message comes only when what it tells of has happened.

export type Message = {
  user_id: number;
  // One line each: what happened, then the details.
  title: string;
  body: string;
  // Where it takes the member: a path on this site, such as /programs/12.
  link: `/${string}`;
  // Those it is about.
  programs?: number[];
  // Pages elsewhere the email adds, such as the notice and where to apply.
  links?: { label: string; url: string }[];
};

// Frozen accounts get none, nor those mousehole no longer lets in. Those who take this kind by
// email get one too. Returns who got theirs.
export async function sendMessages(trx: Transaction<DB>, kind: MessageKind, messages: Message[]) {
  if (messages.length === 0) return new Set<number>();
  const users = await trx
    .selectFrom("users")
    .select(["id", "qq"])
    .where(
      "id",
      "in",
      messages.map((m) => m.user_id),
    )
    .where("frozen", "=", false)
    .where("token_refused_at", "is", null)
    .execute();
  const members = new Set(users.map((user) => user.id));
  const mailable = new Set(users.filter(mayEmail).map((user) => user.id));
  const going = messages.filter((m) => members.has(m.user_id));
  if (going.length === 0) return members;
  // One at a time, so each email knows its message: RETURNING doesn't promise the order of VALUES.
  const written = [];
  for (const m of going) {
    const { id } = await trx
      .insertInto("messages")
      .values({
        user_id: m.user_id,
        kind,
        title: m.title,
        body: m.body,
        link: m.link,
        programs: m.programs ?? [],
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    if (mailable.has(m.user_id)) written.push({ ...m, id });
  }
  await queueEmails(trx, kind, written);
  return members;
}

// Newest first, with whether each was seen before.
export async function listMessages(userId: number, paging: { page: number; per_page: number }) {
  const page = await pageOf(
    db
      .selectFrom("messages")
      .select(["id", "kind", "title", "body", "link", "programs", "created_at", "seen_at"])
      .where("user_id", "=", userId)
      .orderBy("id", "desc"),
    paging,
  );
  return {
    ...page,
    items: page.items.map(({ created_at, seen_at, ...message }) => ({
      ...message,
      created_at: unix(created_at),
      seen: seen_at !== null,
    })),
  };
}

// Up to a message, itself among them: those that came after the page opened stay unseen. Or some
// alone, as the phone app opens them.
export async function markSeen(userId: number, seen: { up_to: number } | { ids: number[] }) {
  await db
    .updateTable("messages")
    .set({ seen_at: new Date() })
    .where("user_id", "=", userId)
    .where((eb) => ("ids" in seen ? eb("id", "in", seen.ids) : eb("id", "<=", seen.up_to)))
    .where("seen_at", "is", null)
    .execute();
}

// Each minute: whose the new messages are, told to mousehole for their phones (design §11.6). All
// again the next minute if it fails: a phone told twice finds nothing new the second time.
export async function tellPhones() {
  const untold = await db
    .selectFrom("messages")
    .innerJoin("users", "users.id", "messages.user_id")
    .select(["messages.id", "users.mousehole_id"])
    .where("messages.told", "=", false)
    .execute();
  if (untold.length === 0) return;
  await tellNews([...new Set(untold.map((m) => m.mousehole_id))]);
  await db
    .updateTable("messages")
    .set({ told: true })
    .where(
      "id",
      "in",
      untold.map((m) => m.id),
    )
    .execute();
}
