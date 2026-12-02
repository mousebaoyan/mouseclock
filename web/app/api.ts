import type { ClientResponse } from "hono/client";
import { data } from "react-router";
import type { z } from "zod";
import type { ErrorSchema } from "../server/platform/http.ts";

// What /api/v1 answered, read the same way by loaders on the server and by the table's cache in
// the browser: a failure goes to the page's error boundary with the API's status and message.
export async function readApi<T>(
  res:
    | ClientResponse<T, 200, "json">
    | ClientResponse<z.infer<typeof ErrorSchema>, 400 | 401 | 403 | 404 | 409, "json">,
): Promise<T> {
  if (res.status !== 200) {
    const body = await res.json();
    throw data(body.error.message, { status: res.status });
  }
  return res.json();
}

// What only members read, such as one's follows or a program's records of edits; null for guests
// and frozen accounts, whose pages go without it.
export async function readIfMember<T>(
  res:
    | ClientResponse<T, 200, "json">
    | ClientResponse<z.infer<typeof ErrorSchema>, 400 | 401 | 403 | 404 | 409, "json">,
): Promise<T | null> {
  if (res.status === 200) return res.json();
  const { error } = await res.json();
  if (error.code === "login_required" || error.code === "member_frozen") return null;
  throw data(error.message, { status: res.status });
}
