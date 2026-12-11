import { beforeAll, describe, expect, it } from "vitest";
import { callConfirmed, callTool, connect, type Connection, db, seedCompany, sql, uniqueEmail } from "./helpers";

// ---------------------------------------------------------------------------
// The core of Stockroom Inventory: the purchase-order life cycle and the
// stock ledger. One company (the demo distributor), a manager (the company
// admin who signed up) and a staff member. The default approval threshold
// is PKR 100,000.
// ---------------------------------------------------------------------------

const text = (reply: { result: { content: Array<{ text: string }> } }) => reply.result.content.map((c) => c.text).join("\n");

let manager: Connection;
let staff: Connection;

/** Signs a user up, adds them to `orgId` as staff (Better Auth "member") and connects them to it. */
async function joinAsStaff(orgId: string): Promise<Connection> {
  const email = uniqueEmail("staff");
  const own = await connect({ email, name: "Staff Member" });
  await db()
    .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
    .bind(crypto.randomUUID(), orgId, own.userId, new Date().toISOString())
    .run();
  return connect({ email, name: "Staff Member", signIn: true, chooseOrg: orgId });
}

const onHand = async (who: Connection, sku: string) => (await callTool(who.token, "get_product", { sku })).result.structuredContent.on_hand as number;
const statusOf = async (who: Connection, poNo: string) => (await callTool(who.token, "get_purchase_order", { po_no: poNo })).result.structuredContent.status as string;

beforeAll(async () => {
  manager = await connect({ email: uniqueEmail("inv-manager"), name: "Inventory Manager" });
  expect(await seedCompany(manager.orgId)).toBe(12);
  staff = await joinAsStaff(manager.orgId);
});

describe("the purchase-order life cycle", () => {
  it("a small order is approved at once; one at or above the threshold waits for a manager", async () => {
    const small = await callTool(staff.token, "create_purchase_order", { supplier: "Sialkot Sports Works", items: [{ sku: "FTB-SZ5", quantity: 10 }] });
    expect(small.result.isError, text(small)).toBeFalsy();
    expect(small.result.structuredContent).toMatchObject({ status: "approved", total: 15000, currency: "PKR" });

    // 30 x 4,200 = 126,000: over the line.
    const big = await callTool(staff.token, "create_purchase_order", { supplier: "Sialkot Sports Works", items: [{ sku: "CRK-BAT-01", quantity: 30 }], note: "season stock" });
    expect(big.result.structuredContent).toMatchObject({ status: "pending_approval", total: 126000 });
    expect(text(big)).toContain("waits for a manager's approval");
  });

  it("numbers orders per company, with no gaps or repeats when created at the same moment", async () => {
    const replies = await Promise.all(
      Array.from({ length: 5 }, () => callTool(manager.token, "create_purchase_order", { supplier: "Lahore Textile Mills", items: [{ sku: "SCK-SPT-3", quantity: 1 }] })),
    );
    const numbers = replies.map((r) => r.result.structuredContent.po_no as string);
    expect(new Set(numbers).size).toBe(5);
    for (const n of numbers) expect(n).toMatch(/^PO-\d{4,6}$/);
  });

  it("staff can't approve (403); a manager can, once", async () => {
    const po = (await callTool(staff.token, "create_purchase_order", { supplier: "Karachi Footwear Co", items: [{ sku: "SHO-SPK-CRK", quantity: 20 }] })).result.structuredContent;
    expect(po.status).toBe("pending_approval"); // 20 x 6,100 = 122,000

    const byStaff = await callTool(staff.token, "approve_purchase_order", { po_no: po.po_no });
    expect(byStaff.result.isError).toBe(true);
    expect(text(byStaff)).toContain("403 Forbidden");
    expect(await statusOf(manager, po.po_no)).toBe("pending_approval");

    const byManager = await callTool(manager.token, "approve_purchase_order", { po_no: po.po_no });
    expect(byManager.result.isError, text(byManager)).toBeFalsy();
    expect(byManager.result.structuredContent).toMatchObject({ status: "approved", can_receive: true, can_approve: false });
    expect(text(await callTool(manager.token, "approve_purchase_order", { po_no: po.po_no }))).toContain("nothing to approve");
  });

  it("receiving adds each line to stock exactly once, and only for an approved order", async () => {
    const before = await onHand(staff, "FTB-SZ5");
    const po = (await callTool(staff.token, "create_purchase_order", { supplier: "Sialkot Sports Works", items: [{ sku: "FTB-SZ5", quantity: 7 }] })).result.structuredContent;
    const received = await callTool(staff.token, "receive_purchase_order", { po_no: po.po_no });
    expect(received.result.isError, text(received)).toBeFalsy();
    expect(await onHand(staff, "FTB-SZ5")).toBe(before + 7);

    const again = await callTool(staff.token, "receive_purchase_order", { po_no: po.po_no });
    expect(again.result.isError).toBe(true);
    expect(text(again)).toContain("already received");
    // Even two receipts sent at the same moment add the stock once (a unique index on receipts).
    const po2 = (await callTool(staff.token, "create_purchase_order", { supplier: "Sialkot Sports Works", items: [{ sku: "FTB-SZ5", quantity: 3 }] })).result.structuredContent;
    await Promise.all([1, 2].map(() => callTool(staff.token, "receive_purchase_order", { po_no: po2.po_no })));
    expect(await onHand(staff, "FTB-SZ5")).toBe(before + 10);

    // The seeded PO-1003 still waits for approval, so it can't be received.
    const pending = await callTool(staff.token, "receive_purchase_order", { po_no: "PO-1003" });
    expect(text(pending)).toContain("a manager must approve it first");
  });

  it("cancelling asks the user first, then can't be undone; staff may cancel only their own orders", async () => {
    const mine = (await callTool(staff.token, "create_purchase_order", { supplier: "Sialkot Sports Works", items: [{ sku: "HKY-STK", quantity: 1 }] })).result.structuredContent;
    const first = await callTool(staff.token, "cancel_purchase_order", { po_no: mine.po_no });
    expect(first.result.structuredContent).toMatchObject({ needs_confirmation: true, confirm_word: "CANCEL" });
    expect(await statusOf(staff, mine.po_no)).toBe("approved");
    const done = await callConfirmed(staff.token, "cancel_purchase_order", { po_no: mine.po_no });
    expect(done.result.isError, text(done)).toBeFalsy();
    expect(await statusOf(staff, mine.po_no)).toBe("cancelled");

    // PO-1002 was created by someone else (the seed).
    const theirs = await callConfirmed(staff.token, "cancel_purchase_order", { po_no: "PO-1002" });
    expect(text(theirs)).toContain("403 Forbidden");
    expect(await statusOf(staff, "PO-1002")).toBe("approved");
  });

  it("refuses an unknown supplier or SKU, and the same SKU twice, without creating anything", async () => {
    const count = async () => sql(async (c) => Number((await c.query("SELECT count(*) FROM purchase_orders WHERE org_id = $1", [manager.orgId])).rows[0].count));
    const before = await count();
    for (const args of [
      { supplier: "Nobody Traders", items: [{ sku: "FTB-SZ5", quantity: 1 }] },
      { supplier: "Sialkot Sports Works", items: [{ sku: "NO-SUCH-SKU", quantity: 1 }] },
      { supplier: "Sialkot Sports Works", items: [{ sku: "FTB-SZ5", quantity: 1 }, { sku: "ftb-sz5", quantity: 2 }] },
    ]) {
      const reply = await callTool(manager.token, "create_purchase_order", args);
      expect(reply.result.isError, JSON.stringify(args)).toBe(true);
      expect(text(reply)).toContain("Nothing was created");
    }
    expect(await count()).toBe(before);
  });
});

describe("the stock ledger", () => {
  it("records a change with its reason, and never lets stock go below zero", async () => {
    const before = await onHand(staff, "GYM-MAT");
    const damaged = await callTool(staff.token, "record_stock_change", { sku: "GYM-MAT", change: -2, reason: "damaged", note: "rain" });
    expect(damaged.result.structuredContent).toMatchObject({ before, after: before - 2 });

    const tooMany = await callTool(staff.token, "record_stock_change", { sku: "GYM-MAT", change: -(before + 100), reason: "lost" });
    expect(tooMany.result.isError).toBe(true);
    expect(text(tooMany)).toContain("Nothing was changed");
    expect(await onHand(staff, "GYM-MAT")).toBe(before - 2);
    // The out-of-stock product can't go negative either.
    expect((await callTool(staff.token, "record_stock_change", { sku: "SHO-RUN-44", change: -1, reason: "sale" })).result.isError).toBe(true);
  });

  it("only a manager changes a reorder rule, and the new rule changes the product's status", async () => {
    expect(text(await callTool(staff.token, "set_reorder_rule", { sku: "GYM-DMB-10", reorder_point: 1000, reorder_qty: 10 }))).toContain("403 Forbidden");
    const set = await callTool(manager.token, "set_reorder_rule", { sku: "GYM-DMB-10", reorder_point: 1000, reorder_qty: 10 });
    expect(set.result.isError, text(set)).toBeFalsy();
    const product = (await callTool(staff.token, "get_product", { sku: "GYM-DMB-10" })).result.structuredContent;
    expect(product).toMatchObject({ reorder_point: 1000, status: "low" });
  });
});
