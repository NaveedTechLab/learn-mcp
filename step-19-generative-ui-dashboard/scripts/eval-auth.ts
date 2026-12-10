// Gets an access token for `npm run evals`, the way an MCP client does:
// register (Dynamic Client Registration), sign in, choose the company,
// consent, then swap the code for a token (OAuth 2.1 with PKCE). The same
// flow as test/helpers.ts connect(), but against the deployed server.
//
// The email and password come from the git-ignored .env (EVAL_EMAIL,
// EVAL_PASSWORD), typed there by the learner. Nothing here prints them or
// the token. The token is for <server>/mcp only (its audience) and expires
// on its own; it is never written to disk.

const REDIRECT_URI = "http://localhost:6274/oauth/callback";
const SCOPE = "openid profile email offline_access stockroom:read stockroom:write";

const b64url = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(new Uint8Array(bytes)).toString("base64url");

/** A browser's cookie jar, reduced to what this flow needs. */
class Cookies {
  private jar = new Map<string, string>();
  keep(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const eq = pair.indexOf("=");
      this.jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
  }
  header() {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

export interface EvalLogin {
  email: string;
  password: string;
  /** Only if the account belongs to several companies: which one the token is for. */
  companyId?: string;
}

/** Signs in to `base` (https://learn-mcp-step-19.<you>.workers.dev) and returns an access token for its /mcp. */
export async function getAccessToken(base: string, login: EvalLogin): Promise<string> {
  const cookies = new Cookies();
  const url = (path: string) => new URL(path, base).toString();
  const fail = async (what: string, res: Response): Promise<never> => {
    // The body of an auth error names the problem; it never echoes the password.
    throw new Error(`${what} failed (HTTP ${res.status}): ${(await res.text()).slice(0, 300)}`);
  };

  const reg = await fetch(url("/api/auth/oauth2/register"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "stockroom evals",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      application_type: "native",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  if (reg.status !== 201) await fail("Client registration", reg);
  const { client_id: clientId } = (await reg.json()) as { client_id: string };

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = new URL("/api/auth/oauth2/authorize", base);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: SCOPE,
    state: crypto.randomUUID(),
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${base}/mcp`,
  }).toString();

  // Each step answers with a redirect or { url }: the next page to visit.
  const next = async (res: Response, what: string): Promise<URL> => {
    cookies.keep(res);
    const location = res.headers.get("location");
    if (location) return new URL(location, base);
    if (!res.ok) await fail(what, res);
    const data = (await res.json()) as { url?: string };
    if (!data.url) throw new Error(`${what}: the server did not say where to go next.`);
    return new URL(data.url, base);
  };
  const post = (path: string, body: Record<string, unknown>) =>
    fetch(url(`/api/auth${path}`), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", origin: base, cookie: cookies.header() },
      body: JSON.stringify(body),
      redirect: "manual",
    });

  let page = await next(await fetch(authorize, { redirect: "manual", headers: { accept: "application/json" } }), "Authorize");
  if (page.pathname !== "/login") throw new Error(`Expected the sign-in page, got ${page.pathname}.`);
  page = await next(await post("/sign-in/email", { email: login.email, password: login.password, oauth_query: page.search.slice(1) }), "Sign-in");

  if (page.pathname === "/choose-company") {
    if (!login.companyId) throw new Error("This account is in several companies: set EVAL_COMPANY_ID in .env to the one the eval should use.");
    const query = page.search.slice(1);
    const active = await post("/organization/set-active", { organizationId: login.companyId, oauth_query: query });
    cookies.keep(active);
    if (active.status !== 200) await fail("Choosing the company", active);
    page = await next(await post("/oauth2/continue", { postLogin: true, oauth_query: query }), "Continue");
  }
  if (page.pathname === "/consent") {
    page = await next(await post("/oauth2/consent", { accept: true, oauth_query: page.search.slice(1) }), "Consent");
  }
  const code = page.searchParams.get("code");
  if (!code) throw new Error(`No authorization code (ended at ${page.pathname}).`);

  const tokenRes = await fetch(url("/api/auth/oauth2/token"), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource: `${base}/mcp` }),
  });
  if (tokenRes.status !== 200) await fail("Token exchange", tokenRes);
  return ((await tokenRes.json()) as { access_token: string }).access_token;
}
