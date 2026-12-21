// Partial COD draft order creation: COD limit, login requirement, server-side
// amounts, shipping, rounding and Shopify error handling.
// Real Prisma/SQLite (isolated test shop) + fake Shopify Admin client.
import { afterAll, describe, expect, test, vi } from "vitest";
import prisma from "./db.server";
import {
  DEFAULT_MAX_ORDER_AMOUNT,
  PartialCodError,
  getAdvancePercentage,
  getMaxOrderAmount,
  getPartialCodDraftOrder,
  isWithinLimit,
  parseCustomerId,
  parseRequest,
  splitAmount,
  toHttpError,
} from "./partial-cod.server";
import { ShopifyApiError, classifyShopifyError, shopifyGraphql } from "./partial-cod-shopify.server";

const SHOP = `pcod-limit-${Date.now()}-${Math.random().toString(36).slice(2)}.myshopify.com`;
vi.spyOn(console, "info").mockImplementation(() => {});
const ENV = { PARTIAL_COD_ADVANCE_PERCENTAGE: "10", PARTIAL_COD_MAX_ORDER_AMOUNT: "49999" };

let seq = 3_000_000_000_000_000 + Date.now(); // unique id range per test file (files run in parallel)
let cartSeq = 0;
const throttled = () => {
  const error = new Error("Throttled");
  error.body = { errors: { graphQLErrors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] } };
  return error;
};

/**
 * Fake Shopify. `subtotal` is the merchandise subtotal after discounts Shopify
 * calculates (shop currency INR); `createdSubtotal` simulates a price change
 * between calculation and creation.
 */
function fakeShopify({
  subtotal = "4900.00",
  createdSubtotal,
  shipping = [{ handle: "std", title: "Standard", price: { amount: "100.0" } }, { handle: "exp", title: "Express", price: { amount: "250.0" } }],
  failures = {},
  variantsAvailable = true,
} = {}) {
  const calls = [];
  const createInputs = [];
  const deleted = [];
  const money = (amount, currencyCode = "INR") => ({ amount, currencyCode });
  const admin = {
    graphql: async (query, { variables }) => {
      const op = query.match(/(query|mutation) (\w+)/)[2];
      calls.push(op);
      const fail = failures[op]?.shift?.();
      if (fail) throw fail();
      let data;
      switch (op) {
        case "PartialCodContext":
          data = {
            shop: { currencyCode: "INR", enabledPresentmentCurrencies: ["INR", "GBP"] },
            paymentTermsTemplates: [
              { id: "gid://shopify/PaymentTermsTemplate/1", paymentTermsType: "RECEIPT" },
              { id: "gid://shopify/PaymentTermsTemplate/9", paymentTermsType: "FULFILLMENT" },
            ],
            nodes: variables.ids.map((id) => ({ id, availableForSale: variantsAvailable, product: { status: "ACTIVE" } })),
          };
          break;
        case "PartialCodCalculate":
          data = {
            draftOrderCalculate: {
              calculatedDraftOrder: {
                subtotalPriceSet: { shopMoney: money(subtotal), presentmentMoney: money(subtotal) },
                availableShippingRates: shipping,
              },
              userErrors: [],
            },
          };
          break;
        case "PartialCodDraftOrderCreate": {
          createInputs.push(variables.input);
          const id = `gid://shopify/DraftOrder/${++seq}`;
          const sub = createdSubtotal ?? subtotal;
          const ship = variables.input.shippingLine ? 100 : 0;
          data = {
            draftOrderCreate: {
              draftOrder: {
                id,
                name: `#D${seq}`,
                invoiceUrl: `https://shop/invoices/${seq}`,
                shippingLine: variables.input.shippingLine ? { title: variables.input.shippingLine.title } : null,
                subtotalPriceSet: { shopMoney: money(sub), presentmentMoney: money(sub) },
                totalPriceSet: { presentmentMoney: money((Number(sub) + ship).toFixed(2)) },
              },
              userErrors: [],
            },
          };
          break;
        }
        case "PartialCodDraftOrderDelete":
          deleted.push(variables.input.id);
          data = { draftOrderDelete: { deletedId: variables.input.id, userErrors: [] } };
          break;
        case "PartialCodDraftState":
          data = { draftOrder: { id: variables.id, status: "OPEN", order: null } };
          break;
        default:
          throw new Error(`unexpected ${op}`);
      }
      return { json: async () => ({ data }) };
    },
  };
  return { admin, calls, createInputs, deleted };
}

const body = (overrides = {}) => ({
  cartToken: `cart-${++cartSeq}-abcdefghijkl`,
  currency: "INR",
  items: [{ variantId: 101, quantity: 1 }],
  discountCodes: [],
  ...overrides,
});
let customer = 1000;
const run = (shopify, requestBody = body(), customerId = String(++customer), env = ENV) =>
  getPartialCodDraftOrder({ admin: shopify.admin, db: prisma, shop: SHOP, env }, requestBody, customerId);

afterAll(async () => {
  await prisma.partialCodDraft.deleteMany({ where: { shop: SHOP } });
  await prisma.partialCodLock.deleteMany({ where: { shop: SHOP } });
  await prisma.$disconnect();
});

describe("COD limit (₹49,999 on the eligible amount)", () => {
  test.each([
    ["49998.00", true],
    ["49999.00", true],
    ["49999.01", false],
    ["50000.00", false],
  ])("eligible amount %s → allowed: %s", async (subtotal, allowed) => {
    const shopify = fakeShopify({ subtotal });
    const result = run(shopify);
    if (allowed) {
      await expect(result).resolves.toMatchObject({ eligibleAmount: subtotal, shopCurrency: "INR" });
      expect(shopify.calls).toContain("PartialCodDraftOrderCreate");
    } else {
      await expect(result).rejects.toMatchObject({ status: 422, code: "over_limit" });
      expect(shopify.calls).not.toContain("PartialCodDraftOrderCreate"); // nothing created
    }
  });

  test("direct API request above the limit is rejected; browser-sent amounts are ignored", async () => {
    const shopify = fakeShopify({ subtotal: "75000.00" });
    const forged = body({ total: "100", subtotal: "100", advance: "10", eligibleAmount: "1" });
    await expect(run(shopify, forged)).rejects.toMatchObject({ code: "over_limit" });
    expect(shopify.calls).not.toContain("PartialCodDraftOrderCreate");
  });

  test("cart increased from ₹49,999 to ₹50,000: the old draft is superseded and no new draft is created", async () => {
    const customerId = String(++customer);
    const cartToken = "cart-increase-abcdefghijkl";
    const first = await run(fakeShopify({ subtotal: "49999.00" }), body({ cartToken }), customerId);
    expect(first.reused).toBe(false);
    const bigger = fakeShopify({ subtotal: "50000.00" });
    await expect(
      run(bigger, body({ cartToken, items: [{ variantId: 101, quantity: 2 }] }), customerId),
    ).rejects.toMatchObject({ code: "over_limit" });
    const records = await prisma.partialCodDraft.findMany({ where: { shop: SHOP, draftOrderId: first.draftOrderId } });
    expect(records[0].status).toBe("SUPERSEDED");
    expect(bigger.calls).not.toContain("PartialCodDraftOrderCreate");
  });

  test("price change between calculation and creation: draft over the limit is deleted and rejected", async () => {
    const shopify = fakeShopify({ subtotal: "49999.00", createdSubtotal: "50010.00" });
    await expect(run(shopify)).rejects.toMatchObject({ code: "over_limit" });
    expect(shopify.deleted).toHaveLength(1);
    expect(await prisma.partialCodDraft.count({ where: { shop: SHOP, draftOrderId: shopify.deleted[0] } })).toBe(0);
  });

  test("shipping is not part of the eligible amount (₹49,999 + ₹100 shipping is allowed)", async () => {
    const result = await run(fakeShopify({ subtotal: "49999.00" }));
    expect(result).toMatchObject({ eligibleAmount: "49999.00", total: "50099.00", shippingIncluded: true });
  });

  test("configurable limit; invalid configuration falls back to ₹49,999", () => {
    expect(getMaxOrderAmount({ PARTIAL_COD_MAX_ORDER_AMOUNT: "25000" })).toBe("25000");
    expect(getMaxOrderAmount({})).toBe(DEFAULT_MAX_ORDER_AMOUNT);
    for (const bad of ["", "abc", "-5", "0", "1e9", "49,999"]) {
      expect(getMaxOrderAmount({ PARTIAL_COD_MAX_ORDER_AMOUNT: bad })).toBe("49999");
    }
    expect(isWithinLimit("49999.00", "49999")).toBe(true);
    expect(isWithinLimit("49999.01", "49999")).toBe(false);
  });
});

describe("request validation and security", () => {
  test("guests are rejected before any Shopify call", async () => {
    const shopify = fakeShopify();
    await expect(run(shopify, body(), null)).rejects.toMatchObject({ status: 401, code: "login_required" });
    await expect(run(shopify, body(), "12abc")).rejects.toMatchObject({ code: "login_required" });
    expect(shopify.calls).toEqual([]);
  });

  test("invalid cart payloads are rejected", () => {
    expect(() => parseRequest(null)).toThrow(PartialCodError);
    expect(() => parseRequest(body({ items: [] }))).toThrow("empty");
    expect(() => parseRequest(body({ items: [{ variantId: "x", quantity: 1 }] }))).toThrow("Invalid product");
    expect(() => parseRequest(body({ items: [{ variantId: 1, quantity: 0 }] }))).toThrow("Invalid quantity");
    expect(() => parseRequest(body({ items: [{ variantId: 1, quantity: 60 }, { variantId: 1, quantity: 60 }] }))).toThrow("Invalid quantity");
    expect(() => parseRequest(body({ currency: "inr" }))).toThrow("currency");
    expect(() => parseRequest(body({ discountCodes: ["a", "b", "c", "d", "e", "f"] }))).toThrow("discount");
    expect(parseCustomerId("123")).toBe("123");
    expect(parseCustomerId("")).toBeNull();
    expect(parseCustomerId("1 OR 1=1")).toBeNull();
  });

  test("duplicate lines are merged and duplicate discount codes removed", () => {
    const parsed = parseRequest(body({ items: [{ variantId: 5, quantity: 1 }, { variantId: 5, quantity: 2 }], discountCodes: ["SAVE", "SAVE", " SAVE "] }));
    expect(parsed.lines).toEqual([{ variantId: "gid://shopify/ProductVariant/5", quantity: 3 }]);
    expect(parsed.discountCodes).toEqual(["SAVE"]);
  });

  test("unavailable products are rejected", async () => {
    await expect(run(fakeShopify({ variantsAvailable: false }))).rejects.toThrow("no longer available");
  });

  test("the draft is created for the signed-in customer with deposit, due-on-fulfillment terms and the cheapest rate", async () => {
    const shopify = fakeShopify();
    await run(shopify, body(), "4242");
    const input = shopify.createInputs[0];
    expect(input).toMatchObject({
      purchasingEntity: { customerId: "gid://shopify/Customer/4242" },
      useCustomerDefaultAddress: true,
      deposit: { percentage: 10 },
      paymentTerms: { paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/9" },
      shippingLine: { shippingRateHandle: "std", title: "Standard" },
    });
  });

  test("no shipping rate for the customer's address → rejected (no free-shipping drafts)", async () => {
    const shopify = fakeShopify({ shipping: [] });
    await expect(run(shopify)).rejects.toMatchObject({ code: "shipping_unavailable" });
    expect(shopify.calls).not.toContain("PartialCodDraftOrderCreate");
  });
});

describe("amounts and rounding", () => {
  test("advance is 10% of the eligible subtotal; COD balance = order total − advance", () => {
    // Order #1085 on the dev store: subtotal ₹4,900 + ₹100 shipping; Shopify charged ₹490.
    expect(splitAmount({ subtotal: "4900.0", total: "5000.0" }, 10, "INR")).toEqual({
      subtotal: "4900.00", total: "5000.00", advance: "490.00", remaining: "4510.00",
    });
  });

  test("rounds to the currency's minor unit", () => {
    expect(splitAmount({ subtotal: "3333.33", total: "3333.33" }, 10, "INR")).toMatchObject({ advance: "333.33", remaining: "3000.00" });
    expect(splitAmount({ subtotal: "1025.05", total: "1025.05" }, 10, "INR")).toMatchObject({ advance: "102.51", remaining: "922.54" });
    expect(splitAmount({ subtotal: "1235", total: "1235" }, 10, "JPY")).toMatchObject({ advance: "124", remaining: "1111" });
    const { advance, remaining, total } = splitAmount({ subtotal: "0.1", total: "0.3" }, 10, "INR");
    expect(Number(advance) + Number(remaining)).toBeCloseTo(Number(total), 10);
  });

  test("percentage configuration is validated", () => {
    expect(getAdvancePercentage({ PARTIAL_COD_ADVANCE_PERCENTAGE: "15" })).toBe(15);
    for (const bad of ["0", "100", "10.5", "x"]) expect(getAdvancePercentage({ PARTIAL_COD_ADVANCE_PERCENTAGE: bad })).toBe(10);
  });
});

describe("Shopify API errors", () => {
  test("THROTTLED responses are retried (safe: the operation wasn't executed)", async () => {
    const shopify = fakeShopify({ failures: { PartialCodContext: [throttled], PartialCodDraftOrderCreate: [throttled] } });
    const result = await run(shopify);
    expect(result.reused).toBe(false);
    expect(shopify.calls.filter((c) => c === "PartialCodDraftOrderCreate")).toHaveLength(2);
  }, 15_000);

  test("a timeout on draftOrderCreate is not retried (could duplicate) and maps to 503", async () => {
    const timeout = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const shopify = fakeShopify({ failures: { PartialCodDraftOrderCreate: [timeout, timeout, timeout] } });
    const error = await run(shopify).catch((e) => e);
    expect(error).toBeInstanceOf(ShopifyApiError);
    expect(shopify.calls.filter((c) => c === "PartialCodDraftOrderCreate")).toHaveLength(1);
    expect(toHttpError(error)).toMatchObject({ status: 503, body: { code: "retry" } });
    expect(await prisma.partialCodLock.count({ where: { shop: SHOP } })).toBe(0);
  });

  test("timeouts on idempotent reads are retried", async () => {
    const timeout = () => Object.assign(new Error("aborted"), { name: "TimeoutError" });
    const calls = [];
    const admin = {
      graphql: async () => {
        calls.push(1);
        if (calls.length < 3) throw timeout();
        return { json: async () => ({ data: { ok: true } }) };
      },
    };
    await expect(shopifyGraphql(admin, "query X { shop { id } }", {}, { sleep: async () => {} })).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(3);
  });

  test("error classification and HTTP mapping", () => {
    expect(classifyShopifyError(throttled()).kind).toBe("throttled");
    expect(classifyShopifyError({ body: { errors: { graphQLErrors: [{ message: "Bad" }] } } }).kind).toBe("graphql");
    expect(classifyShopifyError(new Error("fetch failed")).kind).toBe("transient");
    expect(toHttpError(new PartialCodError("x", 422, "over_limit"))).toEqual({ status: 422, body: { error: "x", code: "over_limit" } });
    expect(toHttpError(new Error("boom"))).toMatchObject({ status: 500 });
    expect(toHttpError(new ShopifyApiError("GraphQL error", { transient: false }))).toMatchObject({ status: 500 });
  });
});
