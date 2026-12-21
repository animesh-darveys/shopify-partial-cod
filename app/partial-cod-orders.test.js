// Partial COD order processing: payment verification, webhooks (duplicates,
// retries), cancellation/refunds and recording the COD balance.
// Real Prisma/SQLite (isolated test shop) + fake Shopify order state.
import { afterAll, describe, expect, test, vi } from "vitest";
import prisma from "./db.server";
import { STATUS } from "./partial-cod-drafts.server";
import {
  CodBalanceError,
  TAGS,
  handleDraftOrderWebhook,
  handleOrderWebhook,
  recordCodBalance,
  verifyAdvance,
} from "./partial-cod-orders.server";

const SHOP = `pcod-orders-${Date.now()}-${Math.random().toString(36).slice(2)}.myshopify.com`;
vi.spyOn(console, "info").mockImplementation(() => {});
let seq = 4_000_000_000_000_000 + Date.now(); // unique id range per test file (files run in parallel)

/** Creates a PartialCodDraft row like the draft-order flow does. */
async function draftRecord(overrides = {}) {
  const n = ++seq;
  return prisma.partialCodDraft.create({
    data: {
      shop: SHOP,
      sessionKey: `session-${n}`,
      fingerprint: `fp-${n}`,
      status: STATUS.ACTIVE,
      draftOrderId: `gid://shopify/DraftOrder/${n}`,
      draftOrderName: `#D${n}`,
      invoiceUrl: `https://shop/invoices/${n}`,
      currency: "INR",
      total: "5000.00",
      advance: "490.00",
      remaining: "4510.00",
      advancePercentage: 10,
      shippingIncluded: true,
      subtotal: "4900.00",
      eligibleAmount: "4900.00",
      shopCurrency: "INR",
      expiresAt: new Date(Date.now() + 86_400_000),
      ...overrides,
    },
  });
}

/**
 * Fake Shopify order. Default: Shopify charged the ₹490 deposit
 * (PARTIALLY_PAID, ₹4,510 outstanding), like order #1085 on the dev store.
 */
function fakeShopify(order = {}) {
  const state = {
    id: `gid://shopify/Order/${++seq}`,
    name: `#${seq}`,
    cancelledAt: null,
    displayFinancialStatus: "PARTIALLY_PAID",
    tags: ["partial-cod"],
    total: "5000.00",
    received: "490.00",
    outstanding: "4510.00",
    refunded: "0.00",
    ...order,
  };
  const calls = [];
  const toOrder = () => ({
    id: state.id,
    name: state.name,
    cancelledAt: state.cancelledAt,
    displayFinancialStatus: state.displayFinancialStatus,
    tags: [...state.tags],
    totalPriceSet: { shopMoney: { amount: state.total, currencyCode: "INR" } },
    totalReceivedSet: { shopMoney: { amount: state.received } },
    totalOutstandingSet: { shopMoney: { amount: state.outstanding } },
    totalRefundedSet: { shopMoney: { amount: state.refunded } },
  });
  const admin = {
    graphql: async (query, { variables }) => {
      const op = query.match(/(query|mutation) (\w+)/)[2];
      calls.push(op);
      let data;
      switch (op) {
        case "PartialCodOrder":
          data = { order: state.missing ? null : toOrder() };
          break;
        case "PartialCodOrderTagsAdd":
          state.tags.push(...variables.tags.filter((t) => !state.tags.includes(t)));
          data = { tagsAdd: { userErrors: [] } };
          break;
        case "PartialCodOrderTagsRemove":
          state.tags = state.tags.filter((t) => !variables.tags.includes(t));
          data = { tagsRemove: { userErrors: [] } };
          break;
        case "PartialCodCollectBalance":
          await new Promise((r) => setTimeout(r, 200)); // Shopify latency
          state.received = (Number(state.received) + Number(state.outstanding)).toFixed(2);
          state.outstanding = "0.00";
          state.displayFinancialStatus = "PAID";
          data = { orderCreateManualPayment: { order: toOrder(), userErrors: [] } };
          break;
        default:
          throw new Error(`unexpected ${op}`);
      }
      return { json: async () => ({ data }) };
    },
  };
  return { admin, state, calls };
}

const deps = (shopify) => ({ db: prisma, admin: shopify.admin, shop: SHOP });
const completedPayload = (record, orderId) => ({
  admin_graphql_api_id: record.draftOrderId,
  status: "completed",
  order_id: Number(orderId.split("/").pop()),
});
const reload = (record) => prisma.partialCodDraft.findUnique({ where: { id: record.id } });

/** A paid Partial COD order (draft completed + webhook processed). */
async function paidOrder(order) {
  const shopify = fakeShopify(order);
  const record = await draftRecord();
  await handleDraftOrderWebhook(deps(shopify), completedPayload(record, shopify.state.id));
  return { shopify, record };
}

afterAll(async () => {
  await prisma.partialCodDraft.deleteMany({ where: { shop: SHOP } });
  await prisma.partialCodLock.deleteMany({ where: { shop: SHOP } });
  await prisma.$disconnect();
});

describe("advance payment verification (draft_orders/update)", () => {
  test("successful 10% payment: COMPLETED, verified and tagged, amounts from Shopify", async () => {
    const { shopify, record } = await paidOrder();
    expect(await reload(record)).toMatchObject({
      status: STATUS.COMPLETED,
      orderId: shopify.state.id,
      financialStatus: "PARTIALLY_PAID",
      amountReceived: "490.00",
      amountOutstanding: "4510.00",
      advanceVerified: true,
    });
    expect(shopify.state.tags).toContain(TAGS.verified);
  });

  test("duplicate webhook delivery: same state, no duplicate tag mutations", async () => {
    const { shopify, record } = await paidOrder();
    const before = shopify.calls.length;
    await handleDraftOrderWebhook(deps(shopify), completedPayload(record, shopify.state.id));
    await handleDraftOrderWebhook(deps(shopify), completedPayload(record, shopify.state.id));
    expect(shopify.calls.slice(before)).toEqual(["PartialCodOrder", "PartialCodOrder"]); // reads only
    expect((await reload(record)).status).toBe(STATUS.COMPLETED);
  });

  test("failed or abandoned payment: the draft stays open, nothing is completed", async () => {
    const shopify = fakeShopify();
    const record = await draftRecord();
    const result = await handleDraftOrderWebhook(deps(shopify), { admin_graphql_api_id: record.draftOrderId, status: "open", order_id: null });
    expect(result.handled).toBe(false);
    expect((await reload(record)).status).toBe(STATUS.ACTIVE);
    expect(shopify.calls).toEqual([]);
  });

  test("order without the advance received (e.g. pending payment) is flagged unverified", async () => {
    const { shopify, record } = await paidOrder({ displayFinancialStatus: "PENDING", received: "0.00", outstanding: "5000.00" });
    expect(await reload(record)).toMatchObject({ advanceVerified: false, financialStatus: "PENDING" });
    expect(shopify.state.tags).toContain(TAGS.unverified);
    expect(shopify.state.tags).not.toContain(TAGS.verified);
  });

  test("an advance smaller than expected is not verified", () => {
    const snapshot = { digits: 2, received: "100.00", financialStatus: "PARTIALLY_PAID" };
    expect(verifyAdvance(snapshot, { eligibleAmount: "4900.00", advancePercentage: 10 }).verified).toBe(false);
    expect(verifyAdvance({ ...snapshot, received: "490.00" }, { eligibleAmount: "4900.00", advancePercentage: 10 }).verified).toBe(true);
    expect(verifyAdvance({ ...snapshot, received: "489.99" }, { eligibleAmount: "4900.00", advancePercentage: 10 }).verified).toBe(true); // 1-unit tolerance
  });

  test("webhook retry: order not readable yet → throws (HTTP 500, Shopify retries), retry succeeds", async () => {
    const shopify = fakeShopify({ missing: true });
    const record = await draftRecord();
    await expect(handleDraftOrderWebhook(deps(shopify), completedPayload(record, shopify.state.id))).rejects.toThrow("not readable");
    shopify.state.missing = false;
    await handleDraftOrderWebhook(deps(shopify), completedPayload(record, shopify.state.id));
    expect(await reload(record)).toMatchObject({ status: STATUS.COMPLETED, advanceVerified: true });
  });

  test("webhooks for drafts that aren't Partial COD are ignored", async () => {
    const shopify = fakeShopify();
    const result = await handleDraftOrderWebhook(deps(shopify), { admin_graphql_api_id: "gid://shopify/DraftOrder/1", status: "completed", order_id: 5 });
    expect(result.handled).toBe(false);
    expect(shopify.calls).toEqual([]);
  });
});

describe("cancellation and refunds (orders/updated)", () => {
  test("cancelled order → record CANCELLED; COD can't be recorded", async () => {
    const { shopify, record } = await paidOrder();
    Object.assign(shopify.state, { cancelledAt: "2026-12-18T10:00:00Z", displayFinancialStatus: "REFUNDED", refunded: "490.00" });
    await handleOrderWebhook(deps(shopify), { admin_graphql_api_id: shopify.state.id });
    expect(await reload(record)).toMatchObject({ status: STATUS.CANCELLED, amountRefunded: "490.00" });
    await expect(recordCodBalance(deps(shopify), shopify.state.id)).rejects.toThrow("cancelled");
    expect(shopify.calls).not.toContain("PartialCodCollectBalance");
  });

  test("refund without cancellation is recorded from Shopify's figures", async () => {
    const { shopify, record } = await paidOrder();
    Object.assign(shopify.state, { displayFinancialStatus: "PARTIALLY_REFUNDED", refunded: "100.00", received: "390.00" });
    await handleOrderWebhook(deps(shopify), { admin_graphql_api_id: shopify.state.id });
    expect(await reload(record)).toMatchObject({ status: STATUS.COMPLETED, amountRefunded: "100.00", financialStatus: "PARTIALLY_REFUNDED" });
  });

  test("orders that aren't Partial COD are ignored without API calls", async () => {
    const shopify = fakeShopify();
    expect((await handleOrderWebhook(deps(shopify), { admin_graphql_api_id: "gid://shopify/Order/1" })).handled).toBe(false);
    expect(shopify.calls).toEqual([]);
  });
});

describe("recording the COD balance (orderCreateManualPayment)", () => {
  test("records Shopify's outstanding balance once; order becomes PAID", async () => {
    const { shopify, record } = await paidOrder();
    const result = await recordCodBalance(deps(shopify), shopify.state.id);
    expect(result).toMatchObject({ alreadyCollected: false, amount: "4510.00" });
    expect(shopify.state).toMatchObject({ displayFinancialStatus: "PAID", received: "5000.00", outstanding: "0.00" });
    const saved = await reload(record);
    expect(saved).toMatchObject({ financialStatus: "PAID", amountOutstanding: "0.00" });
    expect(saved.balanceCollectedAt).toBeInstanceOf(Date);
    expect(shopify.state.tags).toContain(TAGS.collected);
  });

  test("repeating it is a no-op (no second payment)", async () => {
    const { shopify } = await paidOrder();
    await recordCodBalance(deps(shopify), shopify.state.id);
    const again = await recordCodBalance(deps(shopify), shopify.state.id);
    expect(again.alreadyCollected).toBe(true);
    expect(shopify.calls.filter((c) => c === "PartialCodCollectBalance")).toHaveLength(1);
  });

  test("simultaneous requests record exactly one payment", async () => {
    const { shopify } = await paidOrder();
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => recordCodBalance(deps(shopify), shopify.state.id)));
    expect(shopify.calls.filter((c) => c === "PartialCodCollectBalance")).toHaveLength(1);
    expect(results.filter((r) => r.status === "fulfilled" && !r.value.alreadyCollected)).toHaveLength(1);
    expect(shopify.state.received).toBe("5000.00");
  });

  test("refused when the advance isn't verified", async () => {
    const { shopify } = await paidOrder({ displayFinancialStatus: "PENDING", received: "0.00", outstanding: "5000.00" });
    await expect(recordCodBalance(deps(shopify), shopify.state.id)).rejects.toBeInstanceOf(CodBalanceError);
    expect(shopify.calls).not.toContain("PartialCodCollectBalance");
  });

  test("refused for orders that aren't Partial COD", async () => {
    const shopify = fakeShopify();
    await expect(recordCodBalance(deps(shopify), "gid://shopify/Order/424242")).rejects.toMatchObject({ status: 404 });
  });
});
