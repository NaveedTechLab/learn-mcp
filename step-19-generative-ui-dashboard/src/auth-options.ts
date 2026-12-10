import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import type { BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";

// ---------------------------------------------------------------------------
// Better Auth's configuration, kept free of Cloudflare imports so that the
// CLI (npx auth generate, run in Node) can load the same plugins to write the
// D1 schema. src/auth.ts builds the real instance for the Worker from this.
// ---------------------------------------------------------------------------

/** The access-token claim that carries the company chosen at connect time. */
export const ORG_CLAIM = "https://stockroom.example/org_id";

/** Roles inside a company. The creator of a company is its admin. */
export const ROLES = ["admin", "member"] as const;
export type Role = (typeof ROLES)[number];

/** MCP Inspector's local callback origins (allowed in local dev only). */
const INSPECTOR_ORIGINS = new Set(["http://localhost:6274", "http://127.0.0.1:6274"]);

export interface Membership {
  organizationId: string;
  role: string;
}

export interface AuthOptionsInput {
  /** The D1 binding in the Worker; the CLI passes a stand-in. */
  database: BetterAuthOptions["database"];
  /** The public origin of this Worker, e.g. https://learn-mcp-step-19.<you>.workers.dev */
  baseURL: string;
  /** BETTER_AUTH_SECRET: signs cookies and the OAuth query, encrypts the JWT keys. */
  secret: string;
  fetchClientMetadataResource: ClientMetadataResourceFetch;
  /** Creates a user's personal company on sign-up (needs the built auth instance). */
  onUserCreated: (user: { id: string; name: string; email: string }) => Promise<void>;
  /** Lists a user's companies, oldest first. */
  listMemberships: (userId: string) => Promise<Membership[]>;
}

export function buildAuthOptions(input: AuthOptionsInput) {
  const resource = `${input.baseURL}/mcp`;
  const isLocalDev = new URL(input.baseURL).hostname === "localhost";

  return {
    // Better Auth keeps users, sessions, OAuth clients, tokens, signing keys,
    // companies and members here: D1, used for auth data only.
    database: input.database,
    baseURL: input.baseURL,
    // The auth routes live under /api/auth; the issuer is <baseURL>/api/auth.
    basePath: "/api/auth",
    secret: input.secret,

    // People sign in with email and password, so no outside identity provider
    // is needed for the bootcamp. (Step 4's optional SSO adds company sign-in.)
    emailAndPassword: { enabled: true, minPasswordLength: 10 },

    databaseHooks: {
      user: {
        create: {
          // Every user belongs to a company from their first sign-in on.
          after: async (user: { id: string; name: string; email: string }) => {
            await input.onUserCreated(user);
          },
        },
      },
    },

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys (JWKS), so
      // /mcp can check a token locally on every request without a DB lookup.
      jwt(),

      // Companies (tenants) with members and roles. A user who creates a
      // company becomes its "admin" (Better Auth's default would be "owner").
      organization({ creatorRole: "admin" }),

      // mcp() IS the OAuth 2.1 authorization server (built on oauthProvider,
      // so we never add oauthProvider() as well). It also serves the RFC 9728
      // protected-resource metadata that tells clients where to sign in.
      mcp({
        // The MCP endpoint tokens are issued for. Every token's audience is
        // this URL, and /mcp refuses tokens meant for any other server.
        resource,
        // Step 16: least privilege for tokens. stockroom:read lets an app
        // read the company's data; stockroom:write lets it change it (the
        // tool guard, src/guard.ts, checks them per tool). The OIDC scopes
        // stay for sign-in. Admin rights are NOT a scope: they are the role
        // in D1, read on every request.
        scopes: ["openid", "profile", "email", "offline_access", "stockroom:read", "stockroom:write"],
        // Step 16: no client_credentials grant. A token from it has no person
        // behind it, so it could never pass the membership check anyway; not
        // offering it removes the door entirely.
        grantTypes: ["authorization_code", "refresh_token"],
        // Our own pages, served by the Worker (src/pages.ts).
        loginPage: "/login",
        consentPage: "/consent",

        // Dynamic Client Registration: only the fallback the 2026-07-28 spec
        // still allows for clients that don't use Client ID Metadata Documents.
        // It must be open (no login) because a client registers before any
        // user has signed in. CIMD (below) is the preferred way.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,

        // OAuth's security rules refuse plain-http redirect URIs for browser
        // ("web") clients. MCP Inspector registers as one with the callback
        // http://localhost:6274 or http://127.0.0.1:6274 (newer versions), so
        // allow exactly those origins, and only while the server itself runs
        // on localhost (npm run dev). The deployed server keeps the strict rule.
        allowInsecureRedirectUri: (url) => isLocalDev && INSPECTOR_ORIGINS.has(url.origin),

        // After sign-in, if the user belongs to more than one company, ask
        // which company this connection is for. The answer is stored with the
        // consent and copied into every access token (ORG_CLAIM).
        postLogin: {
          page: "/choose-company",
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const memberships = await input.listMemberships(user.id);
            if (memberships.length <= 1) return false;
            const active = session.activeOrganizationId as string | null | undefined;
            const chose = memberships.some((m) => m.organizationId === active);
            // On the way back from /choose-company, continue only if the
            // session now points at one of the user's companies.
            return isContinuation ? !chose : true;
          },
          consentReferenceId: async ({ user, session }) => {
            const memberships = await input.listMemberships(user.id);
            const active = session.activeOrganizationId as string | null | undefined;
            const chosen = memberships.find((m) => m.organizationId === active) ?? memberships[0];
            // No company means no token: fail the sign-in instead of issuing
            // a token that later steps could not scope.
            if (!chosen) throw new Error("This account does not belong to any company yet.");
            return chosen.organizationId;
          },
        },

        // Put the chosen company into the access token. The role is NOT put
        // in the token: /mcp looks it up on every request, so a demotion or
        // removal takes effect on the next call.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { [ORG_CLAIM]: referenceId } : {}),
      }),

      // Client ID Metadata Documents: the client_id IS a URL to a JSON
      // document describing the app (ChatGPT uses this). The profile pins the
      // rules of the MCP 2026-07-28 spec.
      cimd({
        fetchClientMetadataResource: input.fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  } satisfies BetterAuthOptions;
}
