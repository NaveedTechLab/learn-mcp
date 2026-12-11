import { describe, expect, it } from "vitest";
import { checkPlacement, SHARED_PLACEMENT, TenantPlacementError } from "../../src/db";
import { envelopeFor, recheckEnvelope, tenantKey, tenantObjectName } from "../../src/tenant";

// Unit tests for the tenant-scoped helpers every later step builds on.

const A = { orgId: "orgA123", userId: "userA1", requestId: "req-1" };
const B = { orgId: "orgB456", userId: "userB1", requestId: "req-2" };

describe("tenantKey", () => {
  it("always starts with the company", () => {
    expect(tenantKey(A, "settings")).toBe("org:orgA123:settings");
    expect(tenantKey(A, "cache", "summary")).toBe("org:orgA123:cache:summary");
  });

  it("gives two companies different keys for the same name", () => {
    expect(tenantKey(A, "settings")).not.toBe(tenantKey(B, "settings"));
  });

  it("refuses parts that could forge another company's key, and a bare company key", () => {
    expect(() => tenantKey(A, "x:org:orgB456")).toThrow(/Unsafe/);
    expect(() => tenantKey({ orgId: "orgA:evil" }, "settings")).toThrow(/Unsafe/);
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow(/Unsafe/);
    expect(() => tenantKey(A)).toThrow(/at least one part/);
  });
});

describe("tenantObjectName", () => {
  it("names per-user and company-wide objects from the context", () => {
    expect(tenantObjectName(A)).toBe("org:orgA123:user:userA1");
    expect(tenantObjectName(A, "company")).toBe("org:orgA123");
    expect(tenantObjectName({ orgId: "orgB456", userId: "userA1" })).not.toBe(tenantObjectName(A));
  });
});

describe("TenantEnvelope", () => {
  it("carries company, user and request id, nothing else", () => {
    expect(envelopeFor({ ...A, role: "admin" } as never)).toEqual({ orgId: "orgA123", userId: "userA1", requestId: "req-1" });
  });

  it("is re-checked against the CURRENT membership before acting", async () => {
    const env = envelopeFor(A);
    expect(await recheckEnvelope(env, async () => "admin", "admin")).toEqual({ ok: true, role: "admin" });
    // Removed since the work started.
    expect(await recheckEnvelope(env, async () => null)).toMatchObject({ ok: false, reason: expect.stringContaining("no longer a member") });
    // Demoted since the work started.
    expect(await recheckEnvelope(env, async () => "member", "admin")).toMatchObject({ ok: false, reason: expect.stringContaining("no longer an admin") });
    expect(await recheckEnvelope({ ...env, orgId: "" }, async () => "admin")).toMatchObject({ ok: false });
  });
});

describe("the tenant router's placement check", () => {
  it("defaults to the shared database when a company has no tenants row", () => {
    expect(checkPlacement(undefined)).toEqual(SHARED_PLACEMENT);
  });

  it("accepts an explicit shared row", () => {
    expect(checkPlacement({ tier: "shared", db_binding: "HYPERDRIVE" })).toEqual(SHARED_PLACEMENT);
  });

  it("fails closed on anything else, including any dedicated row (the capstone has no dedicated tier)", () => {
    for (const row of [
      { tier: "dedicated", db_binding: "HYPERDRIVE_ENTERPRISE" },
      { tier: "dedicated", db_binding: "HYPERDRIVE" },
      { tier: "dedicated", db_binding: "HYPERDRIVE_SOMEONE_ELSE" },
      { tier: "shared", db_binding: "HYPERDRIVE_ENTERPRISE" },
      { tier: "gold", db_binding: "HYPERDRIVE" },
    ]) {
      expect(() => checkPlacement(row), JSON.stringify(row)).toThrow(TenantPlacementError);
    }
  });
});
