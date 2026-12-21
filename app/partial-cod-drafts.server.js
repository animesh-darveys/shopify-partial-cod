// Idempotent Partial COD draft orders.
// Reuses an open, unpaid deposit draft order for the same customer and cart
// contents; supersedes it when the cart changes; never reuses a paid one.
// Stale drafts (superseded or older than 24 hours) are checked against
// Shopify, then tagged or deleted (PARTIAL_COD_DELETE_STALE_DRAFTS=true).

import { createHash, randomUUID } from "node:crypto";
import { shopifyGraphql } from "./partial-cod-shopify.server";

export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000; // reusable for 24 hours
// Longer than the worst-case draft creation (4 Shopify calls × 15 s timeout
// is bounded by retries; typical < 5 s) so a live request never loses its lock.
const LOCK_TTL_MS = 60 * 1000;
const LOCK_WAIT_MS = 10 * 1000;
const LOCK_POLL_MS = 200;

export const STATUS = {
  ACTIVE: "ACTIVE",
  SUPERSEDED: "SUPERSEDED",
  EXPIRED: "EXPIRED",
  COMPLETED: "COMPLETED",
  INVALID: "INVALID",
  CANCELLED: "CANCELLED", // order cancelled in Shopify after payment
};

/** PARTIAL_COD_DELETE_STALE_DRAFTS=true deletes stale open drafts in Shopify. */
export const shouldDeleteStaleDrafts = (env = process.env) =>
  String(env.PARTIAL_COD_DELETE_STALE_DRAFTS ?? "").toLowerCase() === "true";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function log(event, details) {
  const safe = { ...details };
  if (safe.sessionKey) safe.sessionKey = `${safe.sessionKey.slice(0, 10)}…`;
  console.info(`[partial-cod] ${event}`, JSON.stringify(safe));
}

/**
 * Stable session identity. Logged-in customers are identified by Shopify's
 * signed customer id; guests by their cart token. Only a hash is stored.
 */
export function sessionKeyFor(shop, { cartToken, customerId }) {
  if (customerId) return sha256(`${shop}|customer|${customerId}`);
  if (typeof cartToken !== "string" || cartToken.length < 10 || cartToken.length > 512) {
    return null;
  }
  return sha256(`${shop}|cart|${cartToken}`);
}

/** Fingerprint of everything that changes what the customer would pay for. */
export function cartFingerprint({ lines, currency, discountCodes, customerId, percentage }) {
  const canonical = {
    lines: [...lines]
      .map((l) => [l.variantId, l.quantity])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
    currency,
    discountCodes: [...discountCodes].map((c) => c.toUpperCase()).sort(),
    customerId: customerId ?? null,
    percentage,
  };
  return sha256(JSON.stringify(canonical));
}

// ---------- locking ----------

const isUniqueViolation = (error) => error?.code === "P2002";

export async function acquireLock(db, shop, sessionKey, waitMs = LOCK_WAIT_MS) {
  const token = randomUUID();
  const deadline = Date.now() + waitMs;
  let waited = false;

  for (;;) {
    const now = new Date();
    try {
      await db.partialCodLock.create({
        data: { shop, sessionKey, token, expiresAt: new Date(now.getTime() + LOCK_TTL_MS) },
      });
      return { token, waited };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
    // Take over a stale lock (crashed request) atomically.
    const takeover = await db.partialCodLock.updateMany({
      where: { shop, sessionKey, expiresAt: { lt: now } },
      data: { token, expiresAt: new Date(now.getTime() + LOCK_TTL_MS) },
    });
    if (takeover.count === 1) return { token, waited };

    if (Date.now() > deadline) return null;
    waited = true;
    await sleep(LOCK_POLL_MS);
  }
}

export async function releaseLock(db, shop, sessionKey, token) {
  await db.partialCodLock.deleteMany({ where: { shop, sessionKey, token } }).catch(() => {});
}

// ---------- Shopify state ----------

export async function fetchDraftState(admin, draftOrderId) {
  const data = await shopifyGraphql(
    admin,
    `#graphql
      query PartialCodDraftState($id: ID!) {
        draftOrder(id: $id) {
          id
          status
          invoiceUrl
          order {
            id
            name
          }
        }
      }`,
    { id: draftOrderId },
  );
  return data.draftOrder; // null when deleted in Shopify
}

const STALE_TAG = { [STATUS.SUPERSEDED]: "partial-cod-superseded", [STATUS.EXPIRED]: "partial-cod-expired" };

/** Tags (default) or deletes a stale open draft in Shopify. Never throws. */
async function invalidateInShopify(admin, draftOrderId, status, deleteStale) {
  try {
    if (deleteStale) {
      const data = await shopifyGraphql(
        admin,
        `#graphql
          mutation PartialCodDeleteStale($input: DraftOrderDeleteInput!) {
            draftOrderDelete(input: $input) {
              deletedId
              userErrors {
                message
              }
            }
          }`,
        { input: { id: draftOrderId } },
      );
      const errors = data.draftOrderDelete.userErrors;
      if (errors.length) log("delete-stale-failed", { draftOrderId, error: errors.map((e) => e.message).join(" ") });
      return;
    }
    await shopifyGraphql(
      admin,
      `#graphql
        mutation PartialCodTagStale($id: ID!, $tags: [String!]!) {
          tagsAdd(id: $id, tags: $tags) {
            userErrors {
              message
            }
          }
        }`,
      { id: draftOrderId, tags: [STALE_TAG[status]] },
    );
  } catch (error) {
    log("invalidate-stale-failed", { draftOrderId, status, error: error.message });
  }
}

/**
 * Retires a stale ACTIVE record (cart changed, or older than 24 h). Shopify is
 * checked first so a draft that was paid (webhook missed or delayed) is
 * recorded as COMPLETED instead of being tagged or deleted.
 * @returns {Promise<{ status: string, order?: { id: string, name: string } }>}
 */
async function retireStale({ db, admin, deleteStale }, record, status) {
  const state = await fetchDraftState(admin, record.draftOrderId);
  if (!state) {
    await db.partialCodDraft.update({ where: { id: record.id }, data: { status: STATUS.INVALID } });
    return { status: STATUS.INVALID };
  }
  if (state.status === "COMPLETED" || state.order) {
    await db.partialCodDraft.update({
      where: { id: record.id },
      data: { status: STATUS.COMPLETED, orderId: state.order?.id ?? null, orderName: state.order?.name ?? null },
    });
    log("completed-detected", { draftOrderId: record.draftOrderId, orderId: state.order?.id });
    return { status: STATUS.COMPLETED, order: state.order };
  }
  await db.partialCodDraft.update({ where: { id: record.id }, data: { status } });
  if (state.status === "OPEN" || state.status === "INVOICE_SENT") {
    await invalidateInShopify(admin, record.draftOrderId, status, deleteStale);
  }
  return { status };
}

const toResponse = (record, reused) => ({
  draftOrderId: record.draftOrderId,
  draftOrderName: record.draftOrderName,
  invoiceUrl: record.invoiceUrl,
  currency: record.currency,
  advancePercentage: record.advancePercentage,
  shippingIncluded: record.shippingIncluded,
  total: record.total,
  advance: record.advance,
  remaining: record.remaining,
  subtotal: record.subtotal,
  eligibleAmount: record.eligibleAmount,
  shopCurrency: record.shopCurrency,
  reused,
});

export class AlreadyPaidError extends Error {
  constructor(orderName) {
    super(
      orderName
        ? `This cart has already been paid with Partial COD (order ${orderName}).`
        : "This cart has already been paid with Partial COD.",
    );
    this.status = 409;
    this.alreadyPaid = true;
  }
}

export class BusyError extends Error {
  constructor() {
    super("Your checkout is already being prepared. Please try again in a moment.");
    this.name = "BusyError";
    this.status = 409;
  }
}

/**
 * Returns a reusable draft for (session, fingerprint) or creates one.
 * @param {object} deps { db, admin, now? }
 * @param {object} request { shop, sessionKey, fingerprint }
 * @param {() => Promise<object>} createDraft creates the Shopify draft; returns
 *   { draftOrderId, draftOrderName, invoiceUrl, currency, total, advance, remaining, advancePercentage, shippingIncluded }
 */
export async function getOrCreateDraft({ db, admin, env = process.env, now = () => new Date() }, request, createDraft) {
  const { shop, sessionKey, fingerprint } = request;
  const deps = { db, admin, deleteStale: shouldDeleteStaleDrafts(env) };

  const lock = await acquireLock(db, shop, sessionKey);
  if (!lock) {
    log("lock-timeout", { shop, sessionKey });
    throw new BusyError();
  }

  try {
    const current = now();

    // A paid draft for this exact cart must never lead to a second order.
    const paid = await db.partialCodDraft.findFirst({
      where: {
        shop,
        sessionKey,
        fingerprint,
        status: STATUS.COMPLETED,
        updatedAt: { gt: new Date(current.getTime() - DRAFT_TTL_MS) },
      },
      orderBy: { updatedAt: "desc" },
    });
    if (paid) {
      log("blocked-already-paid", { shop, sessionKey, draftOrderId: paid.draftOrderId });
      throw new AlreadyPaidError();
    }

    const active = await db.partialCodDraft.findMany({
      where: { shop, sessionKey, status: STATUS.ACTIVE },
      orderBy: { createdAt: "desc" },
    });

    for (const record of active) {
      const retire = (status, extra = {}) =>
        db.partialCodDraft.update({ where: { id: record.id }, data: { status, ...extra } });

      if (record.expiresAt <= current || record.fingerprint !== fingerprint) {
        const target = record.expiresAt <= current ? STATUS.EXPIRED : STATUS.SUPERSEDED;
        const result = await retireStale(deps, record, target);
        log(target === STATUS.EXPIRED ? "expired" : "superseded", {
          shop, sessionKey, draftOrderId: record.draftOrderId, result: result.status,
        });
        // A paid draft for this same cart must not lead to a second order.
        if (result.status === STATUS.COMPLETED && record.fingerprint === fingerprint) {
          throw new AlreadyPaidError(result.order?.name);
        }
        continue;
      }

      // Same cart: confirm with Shopify that the draft is still open and unpaid.
      const state = await fetchDraftState(admin, record.draftOrderId);
      if (!state) {
        await retire(STATUS.INVALID);
        log("invalid", { shop, sessionKey, draftOrderId: record.draftOrderId, reason: "deleted" });
        continue;
      }
      if (state.status === "COMPLETED" || state.order) {
        await retire(STATUS.COMPLETED, { orderId: state.order?.id ?? null, orderName: state.order?.name ?? null });
        log("blocked-already-paid", { shop, sessionKey, draftOrderId: record.draftOrderId, orderId: state.order?.id });
        throw new AlreadyPaidError(state.order?.name);
      }
      if (state.status !== "OPEN" && state.status !== "INVOICE_SENT") {
        await retire(STATUS.INVALID);
        log("invalid", { shop, sessionKey, draftOrderId: record.draftOrderId, reason: state.status });
        continue;
      }

      log("reused", { shop, sessionKey, draftOrderId: record.draftOrderId, waitedForLock: lock.waited });
      return toResponse(record, true);
    }

    const created = await createDraft();
    const record = await db.partialCodDraft.create({
      data: {
        shop,
        sessionKey,
        fingerprint,
        status: STATUS.ACTIVE,
        draftOrderId: created.draftOrderId,
        draftOrderName: created.draftOrderName,
        invoiceUrl: created.invoiceUrl,
        currency: created.currency,
        total: created.total,
        advance: created.advance,
        remaining: created.remaining,
        advancePercentage: created.advancePercentage,
        shippingIncluded: Boolean(created.shippingIncluded),
        subtotal: created.subtotal ?? null,
        eligibleAmount: created.eligibleAmount ?? null,
        shopCurrency: created.shopCurrency ?? null,
        expiresAt: new Date(current.getTime() + DRAFT_TTL_MS),
      },
    });
    log("created", { shop, sessionKey, draftOrderId: record.draftOrderId });
    return toResponse(record, false);
  } finally {
    await releaseLock(db, shop, sessionKey, lock.token);
  }
}

/**
 * Webhook: a draft order was completed (paid) in Shopify. Idempotent: repeated
 * deliveries leave the same state. A CANCELLED record is not reopened.
 */
export async function markDraftCompleted(db, shop, draftOrderId, orderId) {
  const result = await db.partialCodDraft.updateMany({
    where: { shop, draftOrderId, status: { not: STATUS.CANCELLED } },
    data: { status: STATUS.COMPLETED, ...(orderId ? { orderId } : {}) },
  });
  if (result.count) log("completed", { shop, draftOrderId, orderId });
  return result.count;
}

// Per-process throttle so the opportunistic sweep runs at most every 10 min per shop.
const lastSweep = new Map();
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Abandoned checkouts: retires ACTIVE drafts older than 24 hours (checking
 * Shopify first, then tagging or deleting the open draft). Bounded per run.
 */
export async function sweepStaleDrafts(
  { db, admin, shop, env = process.env, now = () => new Date(), limit = 10, force = false },
) {
  const current = now();
  if (!force && current.getTime() - (lastSweep.get(shop) ?? 0) < SWEEP_INTERVAL_MS) return { skipped: true };
  lastSweep.set(shop, current.getTime());

  const deps = { db, admin, deleteStale: shouldDeleteStaleDrafts(env) };
  const stale = await db.partialCodDraft.findMany({
    where: { shop, status: STATUS.ACTIVE, expiresAt: { lte: current } },
    orderBy: { expiresAt: "asc" },
    take: limit,
  });

  const results = [];
  for (const record of stale) {
    const lock = await acquireLock(db, shop, record.sessionKey, 0);
    if (!lock) continue; // a live request owns this session; it will retire it
    try {
      const fresh = await db.partialCodDraft.findUnique({ where: { id: record.id } });
      if (fresh?.status !== STATUS.ACTIVE) continue;
      const result = await retireStale(deps, fresh, STATUS.EXPIRED);
      results.push({ draftOrderId: record.draftOrderId, status: result.status });
      log("sweep-expired", { shop, draftOrderId: record.draftOrderId, result: result.status });
    } catch (error) {
      log("sweep-failed", { shop, draftOrderId: record.draftOrderId, error: error.message });
    } finally {
      await releaseLock(db, shop, record.sessionKey, lock.token);
    }
  }
  return { skipped: false, results };
}
