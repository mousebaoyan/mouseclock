import { finishExtraction } from "../server/modules/crawl/queue.ts";
import {
  recordListing,
  recordRun,
  recordScreening,
  recordSnapshot,
} from "../server/modules/crawl/service.ts";
import type { ExtractedProgram } from "../server/modules/crawl/schemas.ts";
import type { ExtractedFields, Kind } from "../server/modules/programs/schemas.ts";
import type { Actor } from "../server/platform/access.ts";
import { beijingDay } from "../server/modules/programs/time.ts";
import { db } from "../server/platform/db.ts";
import { endSession, login, resolveSession } from "../server/modules/accounts/service.ts";
import { createCollege, createSchool, setLogo } from "../server/modules/schools/service.ts";
import { createSource } from "../server/modules/crawl/sources.ts";
import { fakeUsers } from "../test/fake-mousehole.ts";
import { startExtraction } from "../test/programs.ts";
import type { z } from "zod";
import type { SchoolInput } from "../server/modules/schools/schemas.ts";

// Made-up schools, notices and programs for working on pages locally (`pnpm seed`), entered the
// way the crawler's results are, so they go through the same checks and merging. Sites are under
// .example, which resolves nowhere; dates are counted from today, so there are programs open,
// closing, closed and not yet open whenever it runs.

const DAY_MS = 24 * 3600_000;
const USAGE = [{ model: "seed", input_tokens: 0, output_tokens: 0 }];

// A Beijing calendar day `days` from today, as YYYY-MM-DD.
function day(days: number) {
  return beijingDay(new Date(Date.now() + days * DAY_MS));
}

function chinese(date: string) {
  const [y, m, d] = date.split("-").map(Number);
  return `${y}年${m}月${d}日`;
}

type Plan = {
  kind: Kind;
  cohort: number;
  name: string;
  // Days from today.
  published: number;
  opens: number;
  closes: number;
  event?: [number, number];
  majors: string[];
  quota?: string;
  // How sure the made-up model is of the quota: below 0.7 sends it to the review page.
  quotaConfidence?: number;
};

function sure(quote: string, confidence = 0.95) {
  return { evidence: [{ quote }], confidence };
}

// A notice's words, and the fields an extraction finds in them with their sentences.
function write(college: string, plan: Plan) {
  const lines = [`${college}关于举办${plan.name}的通知`];
  const fields: ExtractedFields = {};

  const apply = `报名时间：${chinese(day(plan.opens))}9:00至${chinese(day(plan.closes))}17:00`;
  lines.push(`${apply}，逾期不予受理。`);
  fields.apply = {
    value: {
      start: { date: day(plan.opens), time: "09:00" },
      end: { date: day(plan.closes), time: "17:00" },
    },
    ...sure(apply),
  };
  fields.apply_url = {
    value: "https://yz.example/apply",
    ...sure("报名网址：https://yz.example/apply"),
  };
  lines.push("报名网址：https://yz.example/apply");
  if (plan.event) {
    const [from, to] = plan.event;
    const event = `活动于${chinese(day(from))}至${chinese(day(to))}在本院线下举行`;
    lines.push(`${event}。`);
    fields.event = {
      value: { start: { date: day(from) }, end: { date: day(to) }, mode: "offline" },
      ...sure(event),
    };
  }
  const majors = `招收专业：${plan.majors.join("、")}`;
  lines.push(`${majors}。`);
  fields.majors = { value: plan.majors, ...sure(majors) };
  fields.degrees = { value: ["master", "direct_phd"], ...sure("招收学术学位硕士和直博生") };
  lines.push("招收学术学位硕士和直博生。");
  if (plan.quota) {
    const quota = `拟招收${plan.quota}`;
    lines.push(`${quota}。`);
    fields.quota = { value: plan.quota, ...sure(quota, plan.quotaConfidence) };
  }
  const materials = "申请材料：申请表、成绩单、排名证明、英语成绩证明";
  lines.push(`${materials}。`);
  fields.materials = {
    value: ["申请表", "成绩单", "排名证明", "英语成绩证明"],
    ...sure(materials),
  };
  lines.push("联系人：王老师，电话 000-00000000。");
  return { text: lines.join("\n"), fields };
}

function html(text: string) {
  return text
    .split("\n")
    .map((line) => `<p>${line.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</p>`)
    .join("");
}

// Made-up emblems in a school's colour; the schools without one show how pages stand in for it.
const SCHOOLS = [
  { name: "北辰大学", short_names: ["北辰", "BCU"], tier: "c9", region: "北京", logo: "#8c1d2f" },
  { name: "东湖大学", short_names: ["东湖", "DHU"], tier: "985", region: "湖北", logo: "#1f4e8c" },
  {
    name: "南山理工大学",
    short_names: ["南理工", "南山理工"],
    tier: "211",
    region: "广东",
    logo: "#1d6b4f",
  },
  {
    name: "西江师范大学",
    short_names: ["西江师大"],
    tier: "double_first_class",
    region: "广西",
    logo: null,
  },
  { name: "临海科技大学", short_names: ["临海科大"], tier: null, region: "浙江", logo: null },
] satisfies (z.infer<typeof SchoolInput> & { region: string; logo: string | null })[];

function emblem(name: string, colour: string) {
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><circle cx="48" cy="48" r="47" fill="${colour}"/><circle cx="48" cy="48" r="39" fill="none" stroke="#fff" stroke-width="2.5"/><text x="48" y="61" fill="#fff" font-size="36" font-family="serif" text-anchor="middle">${name.slice(0, 1)}</text></svg>`,
  );
}
const COLLEGES = [
  { name: "计算机学院", directions: ["计算机", "人工智能"] },
  { name: "软件学院", directions: ["软件"] },
  { name: "网络空间安全学院", directions: ["网络安全"] },
];
const MAJORS = ["计算机科学与技术", "软件工程", "人工智能", "网络空间安全"];

// What each college published: this autumn's pre-recommendation and September round, last
// summer's camp, and this winter's camps; some colleges say nothing on some of them.
function plansFor(i: number): Plan[] {
  const majors = MAJORS.slice(i % 2, (i % 2) + 2);
  const plans: Plan[] = [
    {
      kind: "summer_camp",
      cohort: 2027,
      name: "2026 年优秀大学生夏令营",
      published: -160,
      opens: -155,
      closes: -140,
      event: [-110, -107],
      majors,
      quota: `${60 + i * 10} 人左右`,
    },
    {
      kind: "pre_recommendation",
      cohort: 2027,
      name: "2027 年推免生预报名",
      published: -70,
      opens: -65,
      closes: -50,
      majors,
    },
    {
      kind: "winter_camp",
      cohort: 2028,
      name: "2026 年冬令营",
      published: -2 - i,
      opens: -1 - i,
      closes: 3 + i * 4,
      event: [30 + i, 32 + i],
      majors,
      quota: `${30 + i * 5} 人`,
      quotaConfidence: i === 1 ? 0.5 : 0.95,
    },
  ];
  if (i % 3 === 0) {
    plans.push({
      kind: "september_round",
      cohort: 2027,
      name: "2027 年推免生招生（九推）",
      published: -45,
      opens: -40,
      closes: -38,
      majors,
    });
  }
  if (i % 4 === 1) {
    plans.push({
      kind: "summer_camp",
      cohort: 2028,
      name: "2027 年优秀大学生夏令营预告",
      published: -1,
      opens: 200,
      closes: 220,
      majors,
    });
  }
  return plans;
}

const existing = await db.selectFrom("schools").select("id").limit(1).executeTakeFirst();
if (existing) {
  throw new Error("The database already has schools; seed an empty one (docker compose down -v).");
}

// Reuse the local login's admin rather than inventing a second kind of audit actor.
const seedAdmin = fakeUsers.find((user) => user.role === "admin");
if (!seedAdmin) throw new Error("No fake admin available for seed");
const token = await login(seedAdmin, `fake-${seedAdmin.id}`, { ip: null, userAgent: "seed" });
const session = await resolveSession(token);
if (!session) throw new Error("Seed admin has no session");
await endSession(session.id);
const actor: Actor = { user_id: session.viewer.id, via: "web" };

let i = 0;
for (const school of SCHOOLS) {
  const { id: schoolId } = await createSchool(actor, {
    name: school.name,
    short_names: school.short_names,
    tier: school.tier,
  });
  if (school.logo) {
    await setLogo(actor, schoolId, {
      content_type: "image/svg+xml",
      data: emblem(school.name, school.logo),
    });
  }
  for (const college of COLLEGES.slice(0, 2 + (i % 2))) {
    const collegeId = await createCollege(actor, {
      school_id: schoolId,
      name: college.name,
      kind: "college",
      region: school.region,
      directions: college.directions,
    });
    const host = `cs${i}.example`;
    const sourceId = await createSource(actor, {
      college_id: collegeId,
      url: `https://${host}/tzgg.htm`,
      section: "通知公告",
      browser: i === 2,
      keep_all: false,
      config: null,
      unavailable_reason: i === 3 ? "示例：需要登录" : null,
    });

    const plans = plansFor(i);
    const items = [
      ...plans.map((plan, n) => ({
        url: `https://${host}/info/${n + 1}.htm`,
        title: `${college.name}关于举办${plan.name}的通知`,
        published_on: day(plan.published),
      })),
      { url: `https://${host}/info/99.htm`, title: "关于学术报告的通知", published_on: day(-3) },
    ];
    const { pending } = await recordListing(sourceId, items);
    await recordScreening(
      sourceId,
      pending.map((notice) => {
        const relevant = !notice.title.includes("学术报告");
        return { notice_id: notice.id, score: relevant ? 0.9 : 0.05, screened_in: relevant };
      }),
      USAGE,
    );

    for (const [n, plan] of plans.entries()) {
      const notice = pending[n];
      const { text, fields } = write(college.name, plan);
      const { snapshot_id } = await recordSnapshot(notice.id, {
        fetched_at: new Date(),
        html: html(text),
        text,
        attachments: [],
        usage: USAGE,
      });
      const program: ExtractedProgram = {
        college_id: collegeId,
        cohort: plan.cohort,
        kind: plan.kind,
        name: plan.name,
        role: "call",
        fields,
      };
      await finishExtraction(await startExtraction(snapshot_id), {
        programs: [program],
        usage: USAGE,
      });
    }

    // The first college extends its winter camp's deadline, so that program has two versions.
    if (i === 0) {
      const winter = await db
        .selectFrom("programs")
        .select("id")
        .where("college_id", "=", collegeId)
        .where("kind", "=", "winter_camp")
        .executeTakeFirstOrThrow();
      const apply = `报名截止时间延长至${chinese(day(10))}17:00`;
      const text = `${college.name}关于延长冬令营报名时间的通知\n${apply}，其他安排不变。`;
      const listed = await recordListing(sourceId, [
        {
          url: `https://${host}/info/50.htm`,
          title: "关于延长冬令营报名时间的通知",
          published_on: day(0),
        },
      ]);
      const [notice] = listed.pending.filter((p) => p.step === "screen");
      await recordScreening(
        sourceId,
        [{ notice_id: notice.id, score: 0.8, screened_in: true }],
        USAGE,
      );
      const { snapshot_id } = await recordSnapshot(notice.id, {
        fetched_at: new Date(),
        html: html(text),
        text,
        attachments: [],
        usage: USAGE,
      });
      await finishExtraction(await startExtraction(snapshot_id), {
        programs: [
          {
            program_id: winter.id,
            college_id: collegeId,
            cohort: 2028,
            kind: "winter_camp",
            name: plans[2].name,
            role: "update",
            fields: {
              apply: {
                value: { end: { date: day(10), time: "17:00" } },
                evidence: [{ quote: apply }],
                confidence: 0.9,
              },
            },
          },
        ],
        usage: USAGE,
      });
    }

    // The second college's call gives its dates in a file its site wouldn't let the crawler
    // download, so a person checks it for a deadline.
    if (i === 1) {
      const listed = await recordListing(sourceId, [
        {
          url: `https://${host}/info/60.htm`,
          title: `${college.name}2027年预推免招生简章`,
          published_on: day(-1),
        },
      ]);
      const [notice] = listed.pending.filter((p) => p.step === "screen");
      await recordScreening(
        sourceId,
        [{ notice_id: notice.id, score: 0.9, screened_in: true }],
        USAGE,
      );
      const text = `${college.name}2027年预推免招生简章\n报名时间和方式见附件。\n招生简章.pdf`;
      const { snapshot_id } = await recordSnapshot(notice.id, {
        fetched_at: new Date(),
        html: html(text),
        text,
        attachments: [
          {
            name: "招生简章.pdf",
            url: `https://${host}/files/60.pdf`,
            content_type: "application/pdf",
            failure: "download_failed",
            detail: "HTTP 403",
          },
        ],
        usage: USAGE,
      });
      await finishExtraction(await startExtraction(snapshot_id), {
        programs: [
          {
            college_id: collegeId,
            cohort: 2027,
            kind: "pre_recommendation",
            name: "2027年预推免（第二批）",
            role: "call",
            fields: {},
            checked: ["no_deadline", "new"],
          },
        ],
        usage: USAGE,
      });
    }

    // A round a day for the last three days and an hour ago; one site has been refusing since
    // two days ago, and another timed out on two notices today and couldn't download a file.
    for (const ago of [3, 2, 1, 1 / 24]) {
      const started = new Date(Date.now() - ago * DAY_MS);
      const refused = i === 2 && ago < 3;
      await recordRun({
        source_id: sourceId,
        started_at: started,
        finished_at: new Date(started.getTime() + 40_000),
        ...(refused ? { failure: "http_status" as const, detail: "HTTP 403" } : {}),
        listed: refused ? 0 : items.length,
        notice_failures:
          i === 1 && ago < 1
            ? [3, 4].map((n) => ({
                url: `https://${host}/info/${n}.htm`,
                failure: "timeout" as const,
              }))
            : [],
        attachment_failures:
          i === 1 && ago < 1
            ? [
                {
                  notice_url: `https://${host}/info/60.htm`,
                  url: `https://${host}/files/60.pdf`,
                  failure: "download_failed" as const,
                  detail: "HTTP 403",
                },
              ]
            : [],
        attachment_failure_count: i === 1 && ago < 1 ? 1 : 0,
        usage: [],
      });
    }
    i++;
  }
}

const counts = await db
  .selectFrom("programs")
  .select((eb) => eb.fn.countAll<number>().as("programs"))
  .executeTakeFirstOrThrow();
console.log(`Seeded ${SCHOOLS.length} schools, ${i} colleges and ${counts.programs} programs.`);
await db.destroy();
