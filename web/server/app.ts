import { Hono } from "hono";
import { csrf } from "hono/csrf";
import { sql } from "kysely";
import {
  accountsRoutes,
  asVisitor,
  authenticate,
  autoLogin,
  loginRoutes,
} from "./modules/accounts/routes.ts";
import { apiTokenRoutes } from "./modules/accounts/token-routes.ts";
import { mcpRoute } from "./modules/agents/mcp.ts";
import { agentRoutes } from "./modules/agents/routes.ts";
import { dashboardRoutes } from "./modules/crawl/dashboard-routes.ts";
import { crawlerRoutes } from "./modules/crawl/routes.ts";
import { sourceRoutes } from "./modules/crawl/source-routes.ts";
import { tokenRoutes } from "./modules/crawl/token-routes.ts";
import { followRoutes } from "./modules/inclusion/follow-routes.ts";
import { inclusionRequestRoutes } from "./modules/inclusion/request-routes.ts";
import { programsRoutes } from "./modules/programs/routes.ts";
import { remindersRoutes } from "./modules/reminders/routes.ts";
import { feedbackRoutes } from "./modules/review/feedback-routes.ts";
import { reviewItemsRoutes } from "./modules/review/item-routes.ts";
import { reviewRoutes } from "./modules/review/routes.ts";
import { collegeTagRoutes } from "./modules/schools/college-tag-routes.ts";
import { schoolsRoutes } from "./modules/schools/routes.ts";
import { db } from "./platform/db.ts";
import { env } from "./platform/env.ts";
import { bearerToken, createRouter, handleError, type AppEnv } from "./platform/http.ts";
import { SITE_NAME } from "./platform/site.ts";

const api = createRouter()
  .route("/", accountsRoutes)
  .route("/", apiTokenRoutes)
  .route("/", schoolsRoutes)
  .route("/", collegeTagRoutes)
  .route("/", programsRoutes)
  .route("/", remindersRoutes)
  .route("/", inclusionRequestRoutes)
  .route("/", followRoutes)
  .route("/", sourceRoutes)
  .route("/", crawlerRoutes)
  .route("/", tokenRoutes)
  .route("/", dashboardRoutes)
  .route("/", reviewItemsRoutes)
  .route("/", reviewRoutes)
  .route("/", feedbackRoutes);

export type ApiType = typeof api;

const document: Parameters<typeof api.getOpenAPI31Document>[0] = {
  openapi: "3.1.0",
  info: { title: SITE_NAME, version: "1" },
  // A personal token, or for what anyone may read, none.
  security: [{ personalToken: [] }, {}],
};

export const describeApi = () => api.getOpenAPI31Document(document);

api.doc31("/openapi.json", document);

api.all("*", (c) => c.json({ error: { code: "not_found", message: "接口不存在" } }, 404));

const checkOrigin = csrf({ origin: env.PUBLIC_URL });

// Mounted into the outer server, so the middleware here also runs for page requests.
export const app = new Hono<AppEnv>()
  .get("/healthz", async (c) => {
    await sql`select 1`.execute(db);
    return c.text("ok");
  })
  // A cross-site page can make the browser send our cookie, but not a bearer token.
  .use((c, next) => (bearerToken(c) ? next() : checkOrigin(c, next)))
  .use(authenticate, autoLogin)
  .route("/", loginRoutes)
  .route("/", agentRoutes)
  .route("/api/v1", api)
  .onError(handleError);

// Its tools call the API through the app as the caller, as pages do, so it's added once the app
// is there.
app.all(
  "/mcp",
  mcpRoute(describeApi(), (request, visitor) => app.fetch(asVisitor(request, visitor))),
);
