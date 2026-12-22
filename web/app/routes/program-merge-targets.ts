import type { InferResponseType } from "hono/client";
import { apiContext, type createApi } from "../api.server.ts";
import { readApi } from "../api.ts";
import type { Route } from "./+types/program-merge-targets.ts";

type Targets = InferResponseType<
  ReturnType<typeof createApi>["programs"][":id"]["merge-targets"]["$get"],
  200
>;

// What a program can be merged into, once an admin opens the form for it.
export async function loader({ params, context }: Route.LoaderArgs) {
  return readApi<Targets>(
    await context.get(apiContext).programs[":id"]["merge-targets"].$get({ param: params }),
  );
}
