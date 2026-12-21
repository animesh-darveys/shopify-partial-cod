// Partial COD: order-side processing after the customer pays the advance.
//
// - Payment verification: reads the order back from Shopify and checks that
//   the advance was actually received (never assumed from the deposit %).
// - Status sync (webhooks): payment status, amounts, cancellation, refunds.
// - COD balance: records the outstanding balance as a manual payment with
//   orderCreateManualPayment once the courier has collected the cash.
//
// All amounts are Shopify's own figures in the shop currency.

import { createHash } from "node:crypto";
import { STATUS, acquireLock, log, markDraftCompleted, releaseLock } from "./partial-cod-drafts.server";
import { currencyDigits, shopifyGraphql, toMinorUnits } from "./partial-cod-shopify.server";

export const TAGS = {
  verified: "partial-cod-advance-verified",
  unverified: "partial-cod-advance-unverified",
  collected: "partial-cod-balance-collected",
};
export const COD_PAYMENT_METHOD_NAME = "Cash on Delivery (COD)";

export class CodBalanceError extends Error {
  constructor(message, status = 422) {
    super(message);
    this.name = "CodBalanceError";
    this.status = status;
  }
}

const ORDER_FIELDS = `#graphql
  fragment PartialCodOrderFields on Order {
    id
    name
    cancelledAt
    displayFinancialStatus
    tags
    totalPriceSet {
      shopMoney {
        amount
        currencyCode
      }
    }
    totalReceivedSet {
      shopMoney {
        amount
      }
    }
    totalOutstandingSet {
      shopMoney {
        amount
      }
    }
    totalRefundedSet {
      shopMoney {
        amount
      }
    }
  }`;

const ORDER_QUERY = `#graphql
  ${ORDER_FIELDS}
  query PartialCodOrder($id: ID!) {
    order(id: $id) {
      ...PartialCodOrderFields
    }
  }`;

const MANUAL_PAYMENT_MUTATION = `#graphql
  ${ORDER_FIELDS}
  mutation PartialCodCollectBalance($id: ID!, $paymentMethodName: String) {
    orderCreateManualPayment(id: $id, paymentMethodName: $paymentMethodName) {
      order {
        ...PartialCodOrderFields
      }
      userErrors {
        field
        message
      }
    }
  }`;

/** Normalised order snapshot (shop currency). */
export function toSnapshot(order) {
  const currency = order.totalPriceSet.shopMoney.currencyCode;
  return {
    orderId: order.id,
    orderName: order.name,
    currency,
    digits: currencyDigits(currency),
    financialStatus: order.displayFinancialStatus,
    cancelled: Boolean(order.cancelledAt),
    cancelledAt: order.cancelledAt ? new Date(order.cancelledAt) : null,
    total: order.totalPriceSet.shopMoney.amount,
    received: order.totalReceivedSet.shopMoney.amount,
    outstanding: order.totalOutstandingSet.shopMoney.amount,
    refunded: order.totalRefundedSet?.shopMoney?.amount ?? "0",
    tags: order.tags ?? [],
  };
}

/**
 * Was the advance actually received? Expected advance = percentage × eligible
 * amount (the deposit base). A small tolerance covers currency-conversion
 * rounding for non-shop-currency checkouts.
 */
export function verifyAdvance(snapshot, record) {
  const { digits } = snapshot;
  const receivedMinor = toMinorUnits(snapshot.received, digits);
  const eligibleMinor = record?.eligibleAmount ? toMinorUnits(record.eligibleAmount, digits) : 0;
  const expectedMinor = Math.round((eligibleMinor * (record?.advancePercentage ?? 0)) / 100);
  const toleranceMinor = Math.max(1, Math.round(expectedMinor * 0.01));
  const paidStatus = ["PARTIALLY_PAID", "PAID"].includes(snapshot.financialStatus);
  return {
    verified: paidStatus && receivedMinor > 0 && receivedMinor + toleranceMinor >= expectedMinor,
    receivedMinor,
    expectedMinor,
  };
}

async function fetchOrder(admin, orderId) {
  const data = await shopifyGraphql(admin, ORDER_QUERY, { id: orderId });
  return data.order ? toSnapshot(data.order) : null;
}

/** Adds/removes tags only when they differ, so tag updates don't loop webhooks. */
async function reconcileTags(admin, snapshot, wanted, unwanted) {
  const add = wanted.filter((t) => !snapshot.tags.includes(t));
  const remove = unwanted.filter((t) => snapshot.tags.includes(t));
  if (add.length) {
    await shopifyGraphql(
      admin,
      `#graphql
        mutation PartialCodOrderTagsAdd($id: ID!, $tags: [String!]!) {
          tagsAdd(id: $id, tags: $tags) {
            userErrors {
              message
            }
          }
        }`,
      { id: snapshot.orderId, tags: add },
    );
  }
  if (remove.length) {
    await shopifyGraphql(
      admin,
      `#graphql
        mutation PartialCodOrderTagsRemove($id: ID!, $tags: [String!]!) {
          tagsRemove(id: $id, tags: $tags) {
            userErrors {
              message
            }
          }
        }`,
      { id: snapshot.orderId, tags: remove },
    );
  }
  return { add, remove };
}

/** Writes the snapshot to the record(s) of this order and tags the order. */
export async function applyOrderSnapshot({ db, admin, shop }, snapshot) {
  const records = await db.partialCodDraft.findMany({ where: { shop, orderId: snapshot.orderId } });
  if (!records.length) return null;
  const record = records[0];

  const { verified, receivedMinor, expectedMinor } = verifyAdvance(snapshot, record);
  const outstandingMinor = toMinorUnits(snapshot.outstanding, snapshot.digits);
  const collected = !snapshot.cancelled && verified && outstandingMinor === 0 && snapshot.financialStatus === "PAID";

  await db.partialCodDraft.updateMany({
    where: { shop, orderId: snapshot.orderId },
    data: {
      status: snapshot.cancelled ? STATUS.CANCELLED : STATUS.COMPLETED,
      orderName: snapshot.orderName,
      financialStatus: snapshot.financialStatus,
      orderTotal: snapshot.total,
      amountReceived: snapshot.received,
      amountOutstanding: snapshot.outstanding,
      amountRefunded: snapshot.refunded,
      advanceVerified: verified,
      cancelledAt: snapshot.cancelledAt,
      ...(collected && !record.balanceCollectedAt ? { balanceCollectedAt: new Date() } : {}),
      lastSyncedAt: new Date(),
    },
  });

  // Tags tell staff whether the order may be shipped / is settled.
  const wanted = [];
  const unwanted = [];
  if (verified) {
    wanted.push(TAGS.verified);
    unwanted.push(TAGS.unverified);
  } else if (!snapshot.cancelled) {
    wanted.push(TAGS.unverified);
    unwanted.push(TAGS.verified);
  }
  if (collected) wanted.push(TAGS.collected);
  await reconcileTags(admin, snapshot, wanted, unwanted);

  if (!verified && !snapshot.cancelled) {
    log("advance-unverified", {
      shop, orderId: snapshot.orderId, financialStatus: snapshot.financialStatus,
      receivedMinor, expectedMinor,
    });
  }
  return { verified, collected, cancelled: snapshot.cancelled };
}

const gid = (type, value) =>
  typeof value === "string" && value.startsWith("gid://") ? value : value ? `gid://shopify/${type}/${value}` : null;

/**
 * draft_orders/update webhook. Marks the record COMPLETED when the draft was
 * paid, then verifies the advance on the created order. Idempotent; throwing
 * makes Shopify retry the webhook.
 */
export async function handleDraftOrderWebhook({ db, admin, shop }, payload) {
  const draftOrderId = payload?.admin_graphql_api_id ?? gid("DraftOrder", payload?.id);
  if (!draftOrderId) return { handled: false };
  const orderId = gid("Order", payload?.order_id);
  if (payload?.status !== "completed" && !orderId) return { handled: false };

  const count = await markDraftCompleted(db, shop, draftOrderId, orderId);
  if (!count) return { handled: false }; // not a Partial COD draft
  if (!orderId || !admin) return { handled: true, verified: null };

  const snapshot = await fetchOrder(admin, orderId);
  if (!snapshot) throw new Error(`Order ${orderId} not readable yet`); // retried by Shopify
  const result = await applyOrderSnapshot({ db, admin, shop }, snapshot);
  return { handled: true, ...result };
}

/**
 * orders/updated webhook: keeps payment status, cancellation and refunds in
 * sync for Partial COD orders. Ignores other orders without any API call.
 */
export async function handleOrderWebhook({ db, admin, shop }, payload) {
  const orderId = payload?.admin_graphql_api_id ?? gid("Order", payload?.id);
  if (!orderId || !admin) return { handled: false };
  const record = await db.partialCodDraft.findFirst({ where: { shop, orderId } });
  if (!record) return { handled: false };

  const snapshot = await fetchOrder(admin, orderId);
  if (!snapshot) return { handled: false };
  const result = await applyOrderSnapshot({ db, admin, shop }, snapshot);
  return { handled: true, ...result };
}

const orderLockKey = (orderId) => createHash("sha256").update(`order|${orderId}`).digest("hex");

/**
 * Records the COD balance after delivery. The amount is Shopify's own
 * outstanding balance (orderCreateManualPayment without an amount pays the
 * full outstanding balance), so no percentage is assumed. Safe to repeat:
 * a settled order returns { alreadyCollected: true } without a new payment.
 */
export async function recordCodBalance({ db, admin, shop }, orderId) {
  const record = await db.partialCodDraft.findFirst({ where: { shop, orderId } });
  if (!record) throw new CodBalanceError("This is not a Partial COD order.", 404);

  const lockKey = orderLockKey(orderId);
  const lock = await acquireLock(db, shop, lockKey);
  if (!lock) throw new CodBalanceError("This order is already being updated. Please try again.", 409);

  try {
    const snapshot = await fetchOrder(admin, orderId);
    if (!snapshot) throw new CodBalanceError("Order not found in Shopify.", 404);
    if (snapshot.cancelled) throw new CodBalanceError(`Order ${snapshot.orderName} is cancelled.`);

    const { verified } = verifyAdvance(snapshot, record);
    if (!verified) {
      await applyOrderSnapshot({ db, admin, shop }, snapshot);
      throw new CodBalanceError(
        `The advance payment for ${snapshot.orderName} isn't verified (${snapshot.financialStatus}). Check the order before recording COD.`,
      );
    }

    if (toMinorUnits(snapshot.outstanding, snapshot.digits) <= 0) {
      await applyOrderSnapshot({ db, admin, shop }, snapshot);
      return { alreadyCollected: true, orderName: snapshot.orderName, amount: "0", snapshot };
    }

    // Not retried after an unknown outcome: a retry could record cash twice.
    const data = await shopifyGraphql(
      admin,
      MANUAL_PAYMENT_MUTATION,
      { id: orderId, paymentMethodName: COD_PAYMENT_METHOD_NAME },
      { idempotent: false },
    );
    const { order, userErrors } = data.orderCreateManualPayment;
    if (userErrors.length || !order) {
      throw new CodBalanceError(userErrors.map((e) => e.message).join(" ") || "Shopify rejected the payment.");
    }
    const after = toSnapshot(order);
    await applyOrderSnapshot({ db, admin, shop }, after);
    log("cod-balance-recorded", { shop, orderId, amount: snapshot.outstanding, status: after.financialStatus });
    return { alreadyCollected: false, orderName: after.orderName, amount: snapshot.outstanding, snapshot: after };
  } finally {
    await releaseLock(db, shop, lockKey, lock.token);
  }
}
