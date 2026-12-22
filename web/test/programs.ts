import { mergeProgram } from "../server/modules/ingest/extraction.ts";
import type { ExtractedProgram } from "../server/modules/ingest/schemas.ts";
import { db } from "../server/platform/db.ts";

// An extraction of a snapshot under way, as if the crawler had taken it from the queue.
export async function startExtraction(snapshotId: number) {
  const { id } = await db
    .insertInto("extractions")
    .values({ snapshot_id: snapshotId, started_at: new Date() })
    .returning("id")
    .executeTakeFirstOrThrow();
  return id;
}

let notices = 0;

// A notice of the source saying `program`, added the way an extraction of it is; its quotes stand
// in it, and in its first attachment. Returns the program's id.
export async function addNotice(
  sourceId: number,
  {
    title = "通知",
    url = `https://college.example/notices/${++notices}`,
    published_on = null,
    ...said
  }: { title?: string; url?: string; published_on?: string | null } & Pick<
    ExtractedProgram,
    "college_id"
  > &
    Partial<ExtractedProgram>,
) {
  const program: ExtractedProgram = {
    cohort: 2027,
    kind: "summer_camp",
    name: "夏令营",
    role: "call",
    fields: {},
    checked: ["no_deadline", "new"],
    ...said,
  };
  const text = Object.values(program.fields)
    .flatMap((field) => field.evidence.map((e) => e.quote))
    .join("\n");
  return db.transaction().execute(async (trx) => {
    const notice = await trx
      .insertInto("notices")
      .values({ source_id: sourceId, url, title, published_on })
      .returning("id")
      .executeTakeFirstOrThrow();
    const snapshot = await trx
      .insertInto("snapshots")
      .values({ notice_id: notice.id, fetched_at: new Date(), html: "", text })
      .returning("id")
      .executeTakeFirstOrThrow();
    return mergeProgram(
      trx,
      { id: snapshot.id, published_on },
      { body: text, attachments: [{ text, read_from_pictures: false, failure: null }] },
      [],
      program,
    );
  });
}
