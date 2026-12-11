import { describe, expect, it } from "vitest";
import { createClientMetadataFetch, REDIRECT_REFUSED } from "../src/cimd-fetch";

const DOC_URL = "https://client.example/oauth/client.json";

// A stand-in for the network: answers every request with `status`, and
// records what the fetcher asked for.
function fakeNetwork(status: number, headers: Record<string, string> = {}) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const body = status === 304 || (status >= 300 && status < 400) ? null : JSON.stringify({ client_id: DOC_URL });
    return new Response(body, { status, headers });
  }) as typeof fetch;
  return { impl, calls };
}

describe("Client ID Metadata Document fetcher", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect instead of following it`, async () => {
      const net = fakeNetwork(status, { location: "https://evil.example/other.json" });
      await expect(createClientMetadataFetch(net.impl)(DOC_URL)).rejects.toThrow(REDIRECT_REFUSED);
      expect(net.calls).toHaveLength(1);
      expect(net.calls[0].init?.redirect).toBe("manual");
    });
  }

  it("lets 304 Not Modified through, so a cached document can be revalidated", async () => {
    const net = fakeNetwork(304, { etag: '"v1"' });
    const response = await createClientMetadataFetch(net.impl)(DOC_URL, { headers: { "if-none-match": '"v1"' } });
    expect(response.status).toBe(304);
    // The plugin's conditional header reaches the network unchanged.
    expect(new Headers(net.calls[0].init?.headers).get("if-none-match")).toBe('"v1"');
  });

  it("returns a 200 document unchanged", async () => {
    const net = fakeNetwork(200, { "content-type": "application/json" });
    const response = await createClientMetadataFetch(net.impl)(DOC_URL);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ client_id: DOC_URL });
  });

  it("refuses plain http, other ports, credentials and other methods", async () => {
    const net = fakeNetwork(200);
    const f = createClientMetadataFetch(net.impl);
    await expect(f("http://client.example/c.json")).rejects.toThrow(/https/);
    await expect(f("https://client.example:8443/c.json")).rejects.toThrow(/port/);
    await expect(f("https://user:pw@client.example/c.json")).rejects.toThrow(/credentials/);
    await expect(f(DOC_URL, { method: "POST" })).rejects.toThrow(/POST/);
    expect(net.calls).toHaveLength(0);
  });
});
