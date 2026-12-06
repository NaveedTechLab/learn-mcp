import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// ---------------------------------------------------------------------------
// How we fetch a Client ID Metadata Document (CIMD) on Cloudflare Workers.
//
// With CIMD, an AI app's client_id is a URL, for example ChatGPT's
// https://chatgpt.com/oauth/client.json. Our auth server fetches that URL to
// learn the app's name and redirect URIs. Fetching a URL that someone else
// chose is risky (server-side request forgery), so this fetcher is strict:
//
//   - https only, on the default port, with no user name or password in it;
//   - GET or HEAD only (all the CIMD plugin needs);
//   - redirects are NEVER followed: 301, 302, 303, 307 and 308 are refused,
//     because a redirect could point the server somewhere it should not go;
//   - 304 Not Modified is passed through, because the plugin revalidates a
//     cached document with If-None-Match / If-Modified-Since;
//   - a 5-second timeout, combined with the plugin's own abort signal.
//
// Better Auth's Node fetcher (@better-auth/cimd/node) also resolves DNS once
// and pins the connection to a public IP address. Workers cannot do that, but
// a Worker's fetch() goes out through Cloudflare's network and cannot reach
// private addresses (10.x, 192.168.x, localhost, cloud metadata IPs), which
// covers the main reason for pinning. The CIMD plugin also rejects client_id
// URLs on loopback or private hosts before it calls us.
// ---------------------------------------------------------------------------

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TIMEOUT_MS = 5_000;

/** The error message a refused redirect produces (exported for tests). */
export const REDIRECT_REFUSED = "Client metadata fetch refused: the server answered with a redirect";

export function createClientMetadataFetch(fetchImpl: typeof fetch = fetch): ClientMetadataResourceFetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.protocol !== "https:") throw new TypeError("Client metadata fetch refused: only https URLs are allowed");
    if (url.port !== "" && url.port !== "443") throw new TypeError("Client metadata fetch refused: only the default https port is allowed");
    if (url.username || url.password) throw new TypeError("Client metadata fetch refused: URLs with credentials are not allowed");

    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") throw new TypeError(`Client metadata fetch refused: method ${method} is not allowed`);

    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;

    const response = await fetchImpl(url.toString(), {
      method,
      // The plugin owns these (Accept, If-None-Match, ...): pass them through.
      headers: init?.headers,
      // "manual" hands the 3xx back to us instead of following it.
      redirect: "manual",
      signal,
    });

    if (REDIRECT_STATUSES.has(response.status)) {
      // Drop the body so the connection is released.
      await response.body?.cancel();
      throw new TypeError(`${REDIRECT_REFUSED} (${response.status})`);
    }
    // Everything else, including 304 Not Modified, goes back to the plugin,
    // which decides what a 200, 304, 404 or 5xx means.
    return response;
  };
}
