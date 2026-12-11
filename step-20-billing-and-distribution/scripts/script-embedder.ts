// The embedder the Node scripts (npm run embed, npm run eval:retrieval) use.
//
//   --embedder=test         the deterministic test embedder (no network)
//   WORKERS_AI_API_TOKEN    set in .env: bge-m3 through the Workers AI REST API
//   otherwise (default)     bge-m3 through the Worker's own AI binding, via
//                           Wrangler's getPlatformProxy, using your existing
//                           `wrangler login`. No API token is created or stored.
import { getPlatformProxy } from "wrangler";
import { type Embedder, restEmbedder, testEmbedder, workersAiEmbedder } from "../src/embeddings.ts";

export interface ScriptEmbedder {
  embedder: Embedder;
  /** Closes the Wrangler proxy, if one was opened. */
  close: () => Promise<void>;
}

export async function scriptEmbedder(): Promise<ScriptEmbedder> {
  if (process.argv.includes("--embedder=test")) return { embedder: testEmbedder, close: async () => {} };
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.WORKERS_AI_API_TOKEN;
  if (account && token && token !== "replace-me" && account !== "your-account-id") {
    return { embedder: restEmbedder(account, token), close: async () => {} };
  }
  const proxy = await getPlatformProxy<Env>({ configPath: "wrangler.jsonc" });
  return { embedder: workersAiEmbedder(proxy.env.AI), close: () => proxy.dispose() };
}
