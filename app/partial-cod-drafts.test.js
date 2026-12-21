// Integration tests for Partial COD duplicate prevention.
// Uses the real Prisma/SQLite database (isolated by a random test shop) and a
// fake Shopify Admin client that tracks draft order state.
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import prisma from "./db.server";
import {
  DRAFT_TTL_MS,
  STATUS,
  cartFingerprint,
  getOrCreateDraft,
  markDraftCompleted,
  sessionKeyFor,
  sweepStaleDrafts,
} from "./partial-cod-drafts.server";

const SHOP = `pcod-test-${Date.now()}-${Math.random().toString(36).slice(2)}.myshopify.com`;
vi.spyOn(console, "info").mockImplementation(() => {});

const baseCart = {
  lines: [{ variantId: "gid://shopify/ProductVariant/1", quantity: 5 }],
  currency: "INR",
  discountCodes: [],
  customerId: null,
  percentage: 10,
};

/** Fake Shopify: draft orders keyed by id, plus a record of tagsAdd calls. */
let seq = Date.now(); // draft ids must be unique across tests (unique column)
function fakeShopify() {
  const drafts = new Map();
  const tagged = [];
  const deleted = [];
  const admin = {
    graphql: async (query, { variables }) => {
      let data;
      if (query.includes("PartialCodDraftState")) {
        data = { draftOrder: drafts.get(variables.id) ?? null };
      } else if (query.includes("PartialCodTagStale")) {
        tagged.push({ id: variables.id, tags: variables.tags });
        data = { tagsAdd: { userErrors: [] } };
      } else if (query.includes("PartialCodDeleteStale")) {
        deleted.push(variables.input.id);
        drafts.delete(variables.input.id);
        data = { draftOrderDelete: { deletedId: variables.input.id, userErrors: [] } };
      } else {
        throw new Error(`unexpected operation: ${query.slice(0, 80)}`);
      }
      return { json: async () => ({ data }) };
    },
  };
  const createDraft = vi.fn(async () => {
    await new Promise((r) => setTimeout(r, 300)); // simulate Shopify latency
    const id = `gid://shopify/DraftOrder/${++seq}`;
    drafts.set(id, { id, status: "OPEN", invoiceUrl: `https://shop/invoices/${seq}`, order: null });
    return {
      draftOrderId: id,
      draftOrderName: `#D${seq}`,
      invoiceUrl: `https://shop/invoices/${seq}`,
      currency: "INR",
      total: "5000.00",
      advance: "500.00",
      remaining: "4500.00",
      advancePercentage: 10,
      shippingIncluded: false,
    };
  });
  return { admin, drafts, tagged, deleted, createDraft };
}

let shopify;
let token = 0;
const newSession = () => sessionKeyFor(SHOP, { cartToken: `cart-token-${++token}-abcdefghij` });
const request = (sessionKey, cart = baseCart) => ({
  shop: SHOP,
  sessionKey,
  fingerprint: cartFingerprint(cart),
});
const NO_DELETE = { PARTIAL_COD_DELETE_STALE_DRAFTS: "false" };
const call = (sessionKey, cart, now, env = NO_DELETE) =>
  getOrCreateDraft(
    { db: prisma, admin: shopify.admin, env, ...(now ? { now: () => now } : {}) },
    request(sessionKey, cart),
    shopify.createDraft,
  );
const rows = (sessionKey) =>
  prisma.partialCodDraft.findMany({ where: { shop: SHOP, sessionKey }, orderBy: { createdAt: "asc" } });

beforeEach(() => {
  shopify = fakeShopify();
});

afterAll(async () => {
  await prisma.partialCodDraft.deleteMany({ where: { shop: { startsWith: SHOP } } });
  await prisma.partialCodLock.deleteMany({ where: { shop: { startsWith: SHOP } } });
  await prisma.$disconnect();
});

describe("session identity and fingerprint", () => {
  test("cart token and customer produce different, stable session keys", () => {
    const a = sessionKeyFor(SHOP, { cartToken: "token-aaaaaaaaaaaa" });
    expect(a).toBe(sessionKeyFor(SHOP, { cartToken: "token-aaaaaaaaaaaa" }));
    expect(a).not.toBe(sessionKeyFor(SHOP, { cartToken: "token-bbbbbbbbbbbb" }));
    expect(a).not.toBe(sessionKeyFor(SHOP, { cartToken: "token-aaaaaaaaaaaa", customerId: "1" }));
    expect(sessionKeyFor(SHOP, { cartToken: "" })).toBeNull();
    expect(a).not.toContain("token"); // only a hash is stored
  });

  test("fingerprint ignores line/discount order but not contents", () => {
    const two = { ...baseCart, lines: [{ variantId: "a", quantity: 1 }, { variantId: "b", quantity: 2 }] };
    const reversed = { ...two, lines: [...two.lines].reverse() };
    expect(cartFingerprint(two)).toBe(cartFingerprint(reversed));
    expect(cartFingerprint({ ...baseCart, discountCodes: ["x", "Y"] })).toBe(
      cartFingerprint({ ...baseCart, discountCodes: ["y", "X"] }),
    );
    for (const changed of [
      { lines: [{ variantId: "gid://shopify/ProductVariant/1", quantity: 6 }] },
      { currency: "GBP" },
      { discountCodes: ["SAVE10"] },
      { customerId: "42" },
      { percentage: 20 },
    ]) {
      expect(cartFingerprint({ ...baseCart, ...changed })).not.toBe(cartFingerprint(baseCart));
    }
  });
});

describe("draft order reuse", () => {
  test("repeated clicks reuse the same draft order", async () => {
    const session = newSession();
    const first = await call(session);
    const second = await call(session);
    const third = await call(session);
    expect(first.reused).toBe(false);
    expect([second.reused, third.reused]).toEqual([true, true]);
    expect(new Set([first, second, third].map((r) => r.invoiceUrl)).size).toBe(1);
    expect(shopify.createDraft).toHaveBeenCalledTimes(1);
    expect(await rows(session)).toHaveLength(1);
  });

  test("page refresh / back navigation (new request, same cart session) reuses the draft", async () => {
    const session = newSession();
    const before = await call(session);
    // A refreshed or restored page sends a brand-new request with the same cart token.
    const after = await call(sessionKeyFor(SHOP, { cartToken: `cart-token-${token}-abcdefghij` }));
    expect(after.reused).toBe(true);
    expect(after.draftOrderId).toBe(before.draftOrderId);
  });

  test("unchanged cart keeps returning the stored amounts", async () => {
    const session = newSession();
    await call(session);
    const reused = await call(session);
    expect(reused).toMatchObject({ total: "5000.00", advance: "500.00", remaining: "4500.00" });
  });

  test("modified cart creates a new draft and supersedes the old one", async () => {
    const session = newSession();
    const original = await call(session);
    const modified = await call(session, {
      ...baseCart,
      lines: [{ variantId: "gid://shopify/ProductVariant/1", quantity: 6 }],
    });
    expect(modified.reused).toBe(false);
    expect(modified.draftOrderId).not.toBe(original.draftOrderId);
    const [old, current] = await rows(session);
    expect(old.status).toBe(STATUS.SUPERSEDED);
    expect(current.status).toBe(STATUS.ACTIVE);
    expect(shopify.tagged).toEqual([{ id: original.draftOrderId, tags: ["partial-cod-superseded"] }]); // tagged, not deleted
    expect(shopify.drafts.get(original.draftOrderId).status).toBe("OPEN");
  });

  test("different sessions never share a draft", async () => {
    const a = await call(newSession());
    const b = await call(newSession());
    expect(a.draftOrderId).not.toBe(b.draftOrderId);
  });

  test("expired draft (older than 24h) is retired and replaced", async () => {
    const session = newSession();
    const original = await call(session);
    const later = new Date(Date.now() + DRAFT_TTL_MS + 60_000);
    const replacement = await call(session, baseCart, later);
    expect(replacement.reused).toBe(false);
    expect(replacement.draftOrderId).not.toBe(original.draftOrderId);
    const [old] = await rows(session);
    expect(old.status).toBe(STATUS.EXPIRED);
    expect(shopify.tagged).toEqual([{ id: original.draftOrderId, tags: ["partial-cod-expired"] }]);
  });

  test("with PARTIAL_COD_DELETE_STALE_DRAFTS=true a superseded open draft is deleted in Shopify", async () => {
    const session = newSession();
    const original = await call(session);
    await call(session, { ...baseCart, discountCodes: ["SAVE"] }, undefined, { PARTIAL_COD_DELETE_STALE_DRAFTS: "true" });
    expect(shopify.deleted).toEqual([original.draftOrderId]);
    expect(shopify.drafts.has(original.draftOrderId)).toBe(false); // old invoice link can't be paid
    expect((await rows(session))[0].status).toBe(STATUS.SUPERSEDED); // DB record kept
  });

  test("a superseded draft that was actually paid (webhook missed) is recorded as COMPLETED, not tagged", async () => {
    const session = newSession();
    const original = await call(session);
    Object.assign(shopify.drafts.get(original.draftOrderId), {
      status: "COMPLETED",
      order: { id: "gid://shopify/Order/77", name: "#1077" },
    });
    const next = await call(session, { ...baseCart, discountCodes: ["OTHER"] });
    expect(next.reused).toBe(false);
    expect((await rows(session))[0]).toMatchObject({ status: STATUS.COMPLETED, orderId: "gid://shopify/Order/77" });
    expect(shopify.tagged).toEqual([]);
  });

  test("an expired draft for the same cart that was paid blocks a second order", async () => {
    const session = newSession();
    const original = await call(session);
    Object.assign(shopify.drafts.get(original.draftOrderId), { status: "COMPLETED", order: { id: "gid://shopify/Order/78", name: "#1078" } });
    const later = new Date(Date.now() + DRAFT_TTL_MS + 60_000);
    await expect(call(session, baseCart, later)).rejects.toMatchObject({ alreadyPaid: true });
    expect(shopify.createDraft).toHaveBeenCalledTimes(1);
  });

  test("draft deleted in Shopify is marked invalid and replaced", async () => {
    const session = newSession();
    const original = await call(session);
    shopify.drafts.delete(original.draftOrderId);
    const replacement = await call(session);
    expect(replacement.reused).toBe(false);
    expect((await rows(session))[0].status).toBe(STATUS.INVALID);
  });
});

describe("after successful payment", () => {
  test("webhook marks the draft completed and the same cart is blocked", async () => {
    const session = newSession();
    const paid = await call(session);
    expect(await markDraftCompleted(prisma, SHOP, paid.draftOrderId, "gid://shopify/Order/9")).toBe(1);
    await expect(call(session)).rejects.toMatchObject({ alreadyPaid: true, status: 409 });
    expect(shopify.createDraft).toHaveBeenCalledTimes(1);
    expect((await rows(session))[0]).toMatchObject({ status: STATUS.COMPLETED, orderId: "gid://shopify/Order/9" });
  });

  test("completion detected from Shopify even if the webhook hasn't arrived", async () => {
    const session = newSession();
    const paid = await call(session);
    Object.assign(shopify.drafts.get(paid.draftOrderId), {
      status: "COMPLETED",
      order: { id: "gid://shopify/Order/10", name: "#1010" },
    });
    await expect(call(session)).rejects.toThrow("#1010");
    expect((await rows(session))[0].status).toBe(STATUS.COMPLETED);
    expect(shopify.createDraft).toHaveBeenCalledTimes(1);
  });

  test("duplicate webhook delivery is idempotent", async () => {
    const session = newSession();
    const paid = await call(session);
    for (let i = 0; i < 3; i += 1) {
      expect(await markDraftCompleted(prisma, SHOP, paid.draftOrderId, "gid://shopify/Order/11")).toBe(1);
    }
    const all = await rows(session);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ status: STATUS.COMPLETED, orderId: "gid://shopify/Order/11" });
  });

  test("a late webhook without order id keeps the known order id", async () => {
    const session = newSession();
    const paid = await call(session);
    await markDraftCompleted(prisma, SHOP, paid.draftOrderId, "gid://shopify/Order/12");
    await markDraftCompleted(prisma, SHOP, paid.draftOrderId, null);
    expect((await rows(session))[0].orderId).toBe("gid://shopify/Order/12");
  });

  test("a cancelled order is not reopened by a webhook and doesn't block re-ordering the same cart", async () => {
    const session = newSession();
    const paid = await call(session);
    await markDraftCompleted(prisma, SHOP, paid.draftOrderId, "gid://shopify/Order/13");
    await prisma.partialCodDraft.updateMany({ where: { draftOrderId: paid.draftOrderId }, data: { status: STATUS.CANCELLED } });
    expect(await markDraftCompleted(prisma, SHOP, paid.draftOrderId, "gid://shopify/Order/13")).toBe(0);
    const again = await call(session);
    expect(again.reused).toBe(false);
    expect(again.draftOrderId).not.toBe(paid.draftOrderId);
  });

  test("a different cart after payment creates a new draft", async () => {
    const session = newSession();
    const paid = await call(session);
    await markDraftCompleted(prisma, SHOP, paid.draftOrderId, null);
    const next = await call(session, { ...baseCart, discountCodes: ["NEW"] });
    expect(next.reused).toBe(false);
  });
});

describe("concurrency", () => {
  test("simultaneous clicks create exactly one draft order", async () => {
    const session = newSession();
    const results = await Promise.all(Array.from({ length: 5 }, () => call(session)));
    expect(shopify.createDraft).toHaveBeenCalledTimes(1);
    expect(new Set(results.map((r) => r.draftOrderId)).size).toBe(1);
    expect(results.filter((r) => !r.reused)).toHaveLength(1);
    expect(await rows(session)).toHaveLength(1);
    expect(await prisma.partialCodLock.count({ where: { shop: SHOP, sessionKey: session } })).toBe(0);
  });

  test("a stale lock from a crashed request is taken over", async () => {
    const session = newSession();
    await prisma.partialCodLock.create({
      data: { shop: SHOP, sessionKey: session, token: "crashed", expiresAt: new Date(Date.now() - 1000) },
    });
    const result = await call(session);
    expect(result.reused).toBe(false);
  });
});

describe("abandoned checkouts (sweep)", () => {
  const sweep = (now, extra = {}) =>
    sweepStaleDrafts({ db: prisma, admin: shopify.admin, shop: SHOP, env: NO_DELETE, now: () => now, force: true, limit: 100, ...extra });

  test("unpaid drafts older than 24h are expired and tagged; recent ones are kept", async () => {
    const old = newSession();
    const recent = newSession();
    const a = await call(old);
    const b = await call(recent);
    await prisma.partialCodDraft.updateMany({ where: { draftOrderId: a.draftOrderId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await sweep(new Date());
    expect((await rows(old))[0].status).toBe(STATUS.EXPIRED);
    expect((await rows(recent))[0].status).toBe(STATUS.ACTIVE);
    expect(shopify.tagged).toContainEqual({ id: a.draftOrderId, tags: ["partial-cod-expired"] });
    expect(shopify.tagged.map((t) => t.id)).not.toContain(b.draftOrderId);
  });

  test("an old draft that was paid is recorded as COMPLETED by the sweep", async () => {
    const session = newSession();
    const a = await call(session);
    Object.assign(shopify.drafts.get(a.draftOrderId), { status: "COMPLETED", order: { id: "gid://shopify/Order/79", name: "#1079" } });
    await prisma.partialCodDraft.updateMany({ where: { draftOrderId: a.draftOrderId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await sweep(new Date());
    expect((await rows(session))[0]).toMatchObject({ status: STATUS.COMPLETED, orderName: "#1079" });
  });

  test("the sweep is throttled per shop unless forced", async () => {
    const first = await sweepStaleDrafts({ db: prisma, admin: shopify.admin, shop: `${SHOP}-throttle`, env: NO_DELETE });
    const second = await sweepStaleDrafts({ db: prisma, admin: shopify.admin, shop: `${SHOP}-throttle`, env: NO_DELETE });
    expect(first.skipped).toBe(false);
    expect(second.skipped).toBe(true);
  });

  test("a session with a live request (lock held) is skipped", async () => {
    const session = newSession();
    const a = await call(session);
    await prisma.partialCodDraft.updateMany({ where: { draftOrderId: a.draftOrderId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await prisma.partialCodLock.create({ data: { shop: SHOP, sessionKey: session, token: "live", expiresAt: new Date(Date.now() + 60_000) } });
    await sweep(new Date());
    expect((await rows(session))[0].status).toBe(STATUS.ACTIVE);
    await prisma.partialCodLock.deleteMany({ where: { shop: SHOP, sessionKey: session } });
  });
});

describe("reliability", () => {
  test("a database failure while saving the draft propagates and releases the lock", async () => {
    const session = newSession();
    const failingDb = {
      partialCodLock: prisma.partialCodLock,
      partialCodDraft: {
        findFirst: (...a) => prisma.partialCodDraft.findFirst(...a),
        findMany: (...a) => prisma.partialCodDraft.findMany(...a),
        update: (...a) => prisma.partialCodDraft.update(...a),
        create: async () => {
          throw new Error("database is locked");
        },
      },
    };
    await expect(
      getOrCreateDraft({ db: failingDb, admin: shopify.admin, env: NO_DELETE }, request(session), shopify.createDraft),
    ).rejects.toThrow("database is locked");
    expect(await prisma.partialCodLock.count({ where: { shop: SHOP, sessionKey: session } })).toBe(0);
  });

  test("a Shopify failure while creating the draft stores nothing and releases the lock", async () => {
    const session = newSession();
    const failing = vi.fn(async () => {
      throw new Error("Shopify timeout");
    });
    await expect(
      getOrCreateDraft({ db: prisma, admin: shopify.admin, env: NO_DELETE }, request(session), failing),
    ).rejects.toThrow("Shopify timeout");
    expect(await rows(session)).toHaveLength(0);
    expect(await prisma.partialCodLock.count({ where: { shop: SHOP, sessionKey: session } })).toBe(0);
  });
});
