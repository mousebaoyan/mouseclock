import type { Config } from "@react-router/dev/config";

export default {
  // Every route comes with the first page, 2 KB that browsers keep, instead of a request for the
  // links of each page: a click that waited for one cut off would end in an error nobody expects.
  routeDiscovery: { mode: "initial" },
} satisfies Config;
