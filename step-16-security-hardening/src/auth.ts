import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { buildAuthOptions, type Membership } from "./auth-options";
import { createClientMetadataFetch } from "./cimd-fetch";

// One Better Auth instance per copy of the Worker, built on first use.
// It holds configuration and caches only (signing keys, CIMD documents);
// every user, session, token and membership lives in D1, so any copy of the
// Worker can answer any request.

function createAuth() {
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) {
    throw new Error("BETTER_AUTH_SECRET is missing or shorter than 32 characters. Set it in .dev.vars (local) or with `wrangler secret put` (deployed).");
  }

  const listMemberships = async (userId: string): Promise<Membership[]> => {
    const ctx = await auth.$context;
    const rows = await ctx.adapter.findMany<{ organizationId: string; role: string }>({
      model: "member",
      where: [{ field: "userId", value: userId }],
      sortBy: { field: "createdAt", direction: "asc" },
      limit: 100,
    });
    return rows.map((r) => ({ organizationId: r.organizationId, role: r.role }));
  };

  const auth = betterAuth(
    buildAuthOptions({
      database: env.AUTH_DB,
      baseURL: env.BETTER_AUTH_URL,
      secret: env.BETTER_AUTH_SECRET,
      fetchClientMetadataResource: createClientMetadataFetch(),
      listMemberships,
      // A first sign-up gets a personal company, with the user as its admin.
      onUserCreated: async (user) => {
        const first = (user.name || user.email.split("@")[0] || "My").slice(0, 60);
        await auth.api.createOrganization({
          body: {
            name: `${first}'s company`,
            // Slugs must be unique; the user id makes it so.
            slug: `personal-${user.id.toLowerCase()}`,
            userId: user.id,
          },
        });
      },
    }),
  );
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;

let cached: Auth | undefined;

export function getAuth(): Auth {
  cached ??= createAuth();
  return cached;
}
