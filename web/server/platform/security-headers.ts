import { NONCE, secureHeaders } from "hono/secure-headers";
import { env } from "./env.ts";

const https = new URL(env.PUBLIC_URL).protocol === "https:";

// Design §15. The CSP, with a nonce for the scripts pages write inline, comes with HTTPS, as the
// site is served: over HTTP, local development keeps the inline scripts Vite adds for hot
// reloading. Inline styles stay allowed for the style attributes components set. HSTS is set by
// the proxy in front.
export const securityHeaders = secureHeaders({
  contentSecurityPolicy: https
    ? {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", NONCE],
        styleSrc: ["'self'", "'unsafe-inline'"],
        // Members' avatars are mousehole's.
        imgSrc: ["'self'", "data:", new URL(env.MOUSEHOLE_URL).origin],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      }
    : undefined,
  strictTransportSecurity: false,
  referrerPolicy: "strict-origin-when-cross-origin",
  // Our other sites under the same domain may show the emblems.
  crossOriginResourcePolicy: "same-site",
  xFrameOptions: "DENY",
});
