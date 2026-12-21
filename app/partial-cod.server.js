// Partial COD: creates a Shopify draft order with a deposit and "Due on
// fulfillment" payment terms. The customer pays the advance in Shopify-hosted
// checkout (draft order invoice); the balance stays outstanding and is
// collected in cash at delivery. No external payment gateway is involved.
//
// Every amount used for a decision (COD limit, expected advance) comes from
// Shopify's own calculation, never from the browser.

import { cartFingerprint, getOrCreateDraft, log, sessionKeyFor } from "./partial-cod-drafts.server";
import {
  ShopifyApiError,
  currencyDigits,
  fromMinorUnits,
  shopifyGraphql,
  toMinorUnits,
} from "./partial-cod-shopify.server";

const DEFAULT_ADVANCE_PERCENTAGE = 10;
export const DEFAULT_MAX_ORDER_AMOUNT = "49999";
const MAX_LINES = 50;
const MAX_QUANTITY = 100;
const MAX_DISCOUNT_CODES = 5;

export class PartialCodError extends Error {
  /**
   * @param {string} message customer-facing message
   * @param {number} [status]
   * @param {string} [code] machine-readable reason for the storefront
   */
  constructor(message, status = 422, code = undefined) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ---------- configuration (environment variables) ----------

/** Advance percentage (Shopify allows 1–99). PARTIAL_COD_ADVANCE_PERCENTAGE, default 10. */
export function getAdvancePercentage(env = process.env) {
  const value = Number(env.PARTIAL_COD_ADVANCE_PERCENTAGE ?? DEFAULT_ADVANCE_PERCENTAGE);
  return Number.isInteger(value) && value >= 1 && value <= 99 ? value : DEFAULT_ADVANCE_PERCENTAGE;
}

/**
 * Highest eligible order value for Partial COD, in the shop's currency.
 * PARTIAL_COD_MAX_ORDER_AMOUNT, default 49999 (₹49,999). Invalid values fall
 * back to the default so a typo can never remove the limit.
 */
export function getMaxOrderAmount(env = process.env) {
  const raw = String(env.PARTIAL_COD_MAX_ORDER_AMOUNT ?? DEFAULT_MAX_ORDER_AMOUNT).trim();
  return /^\d{1,12}(\.\d{1,2})?$/.test(raw) && Number(raw) > 0 ? raw : DEFAULT_MAX_ORDER_AMOUNT;
}

/**
 * COD eligibility rule (see docs/PARTIAL_COD_IMPLEMENTATION_AND_DEPLOYMENT_GUIDE.md §6):
 * eligible amount = merchandise subtotal after all discounts (line, order and
 * automatic), in the shop currency, as calculated by Shopify. Prices on this
 * store include taxes, so taxes are included; shipping is excluded. This is
 * the same amount the cart page shows as the cart total and the same base
 * Shopify uses for the deposit.
 */
export function isWithinLimit(eligibleAmount, maxAmount, digits = 2) {
  return toMinorUnits(eligibleAmount, digits) <= toMinorUnits(maxAmount, digits);
}

// ---------- request validation ----------

/** Validates the untrusted request body. Only variant IDs and quantities are accepted. */
export function parseRequest(body) {
  if (!body || typeof body !== "object") throw new PartialCodError("Invalid request.", 400);

  const { items, currency, discountCodes = [], cartToken } = body;
  if (!Array.isArray(items) || items.length === 0) throw new PartialCodError("Your cart is empty.");
  if (items.length > MAX_LINES) throw new PartialCodError("Too many items in the cart.");

  const quantities = new Map();
  for (const item of items) {
    const variantId = Number(item?.variantId);
    const quantity = Number(item?.quantity);
    if (!Number.isSafeInteger(variantId) || variantId <= 0) throw new PartialCodError("Invalid product in cart.");
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      throw new PartialCodError("Invalid quantity in cart.");
    }
    quantities.set(variantId, (quantities.get(variantId) ?? 0) + quantity);
  }
  for (const quantity of quantities.values()) {
    if (quantity > MAX_QUANTITY) throw new PartialCodError("Invalid quantity in cart.");
  }

  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
    throw new PartialCodError("Invalid currency.");
  }
  if (!Array.isArray(discountCodes) || discountCodes.length > MAX_DISCOUNT_CODES) {
    throw new PartialCodError("Invalid discount codes.");
  }
  const codes = [
    ...new Set(
      discountCodes
        .filter((c) => typeof c === "string" && c.trim() && c.length <= 255)
        .map((c) => c.trim()),
    ),
  ];

  return {
    lines: [...quantities].map(([id, quantity]) => ({
      variantId: `gid://shopify/ProductVariant/${id}`,
      quantity,
    })),
    currency,
    discountCodes: codes,
    cartToken: typeof cartToken === "string" ? cartToken : null,
  };
}

/** Validates Shopify's signed logged_in_customer_id. */
export function parseCustomerId(value) {
  if (value === null || value === undefined || value === "") return null;
  return /^\d{1,20}$/.test(String(value)) ? String(value) : null;
}

// ---------- amounts ----------

/**
 * Expected split, computed from Shopify's calculated amounts.
 * advance = percentage × eligible subtotal (shipping excluded, as Shopify's
 * draft order deposit does); remaining = order total − advance.
 * Display only: the authoritative amounts are read back from the paid order.
 */
export function splitAmount({ subtotal, total }, percentage, currency) {
  const digits = currencyDigits(currency);
  const subtotalMinor = toMinorUnits(subtotal, digits);
  const totalMinor = toMinorUnits(total, digits);
  const advanceMinor = Math.round((subtotalMinor * percentage) / 100);
  return {
    subtotal: fromMinorUnits(subtotalMinor, digits),
    total: fromMinorUnits(totalMinor, digits),
    advance: fromMinorUnits(advanceMinor, digits),
    remaining: fromMinorUnits(totalMinor - advanceMinor, digits),
  };
}

// ---------- Shopify ----------

const CONTEXT_QUERY = `#graphql
  query PartialCodContext($ids: [ID!]!) {
    shop {
      currencyCode
      enabledPresentmentCurrencies
    }
    paymentTermsTemplates {
      id
      paymentTermsType
    }
    nodes(ids: $ids) {
      ... on ProductVariant {
        id
        availableForSale
        product {
          status
        }
      }
    }
  }`;

const CALCULATE_MUTATION = `#graphql
  mutation PartialCodCalculate($input: DraftOrderInput!) {
    draftOrderCalculate(input: $input) {
      calculatedDraftOrder {
        subtotalPriceSet {
          shopMoney {
            amount
            currencyCode
          }
          presentmentMoney {
            amount
            currencyCode
          }
        }
        availableShippingRates {
          handle
          title
          price {
            amount
          }
        }
      }
      userErrors {
        field
        message
      }
    }
  }`;

const CREATE_MUTATION = `#graphql
  mutation PartialCodDraftOrderCreate($input: DraftOrderInput!) {
    draftOrderCreate(input: $input) {
      draftOrder {
        id
        name
        invoiceUrl
        shippingLine {
          title
        }
        subtotalPriceSet {
          shopMoney {
            amount
            currencyCode
          }
          presentmentMoney {
            amount
            currencyCode
          }
        }
        totalPriceSet {
          presentmentMoney {
            amount
            currencyCode
          }
        }
      }
      userErrors {
        field
        message
      }
    }
  }`;

const DELETE_MUTATION = `#graphql
  mutation PartialCodDraftOrderDelete($input: DraftOrderDeleteInput!) {
    draftOrderDelete(input: $input) {
      deletedId
      userErrors {
        message
      }
    }
  }`;

const limitMessage = (maxAmount, currency) =>
  `Partial COD is available only for orders up to ${currency} ${Number(maxAmount).toLocaleString("en-IN")}. ` +
  "Please choose Full Prepaid.";

/**
 * Returns the deposit draft order for a storefront cart, reusing an open,
 * unpaid draft for the same customer and cart contents.
 * @param {object} deps { admin, db, shop, env? }
 * @param {object} body untrusted JSON body from the storefront
 * @param {string|null} rawCustomerId logged_in_customer_id from the signed proxy request
 */
export async function getPartialCodDraftOrder({ admin, db, shop, env = process.env }, body, rawCustomerId) {
  const request = parseRequest(body);
  const customerId = parseCustomerId(rawCustomerId);
  // Logged-in customers only: the store requires sign-in for checkout, and the
  // draft needs the customer's address to charge shipping (guest drafts would
  // otherwise ship free) and a stable identity for duplicate prevention.
  if (!customerId) {
    throw new PartialCodError("Please log in to use Partial COD.", 401, "login_required");
  }

  const percentage = getAdvancePercentage(env);
  const maxOrderAmount = getMaxOrderAmount(env);
  const sessionKey = sessionKeyFor(shop, { cartToken: request.cartToken, customerId });
  const fingerprint = cartFingerprint({ ...request, customerId, percentage });

  return getOrCreateDraft({ db, admin, env }, { shop, sessionKey, fingerprint }, () =>
    createDraftOrder(admin, request, customerId, { percentage, maxOrderAmount }),
  );
}

async function createDraftOrder(admin, request, customerId, { percentage, maxOrderAmount }) {
  const context = await shopifyGraphql(admin, CONTEXT_QUERY, {
    ids: request.lines.map((l) => l.variantId),
  });
  const shopCurrency = context.shop.currencyCode;

  if (request.currency !== shopCurrency &&
      !context.shop.enabledPresentmentCurrencies.includes(request.currency)) {
    throw new PartialCodError(`Partial COD isn't available in ${request.currency}.`);
  }

  const unavailable = context.nodes.some(
    (node) => !node || !node.availableForSale || node.product?.status !== "ACTIVE",
  );
  if (unavailable) throw new PartialCodError("Some items in your cart are no longer available.");

  const dueOnFulfillment = context.paymentTermsTemplates.find(
    (t) => t.paymentTermsType === "FULFILLMENT",
  );
  if (!dueOnFulfillment) throw new PartialCodError("Partial COD isn't configured for this store.", 503);

  const input = {
    lineItems: request.lines,
    presentmentCurrencyCode: request.currency,
    discountCodes: request.discountCodes,
    acceptAutomaticDiscounts: true,
    purchasingEntity: { customerId: `gid://shopify/Customer/${customerId}` },
    useCustomerDefaultAddress: true,
    paymentTerms: { paymentTermsTemplateId: dueOnFulfillment.id },
    deposit: { percentage },
    tags: ["partial-cod"],
    note: `Partial COD: ${percentage}% advance paid online at checkout, balance due on delivery (COD).`,
    customAttributes: [
      { key: "payment_type", value: "PARTIAL_COD" },
      { key: "advance_percentage", value: String(percentage) },
    ],
  };

  // 1. Shopify calculates the eligible amount and the shipping rates for the
  //    customer's default address. draftOrderCalculate has no side effects.
  const calculated = await shopifyGraphql(admin, CALCULATE_MUTATION, { input });
  const { calculatedDraftOrder, userErrors: calcErrors } = calculated.draftOrderCalculate;
  if (calcErrors?.length || !calculatedDraftOrder) {
    throw new PartialCodError(
      calcErrors?.map((e) => e.message).join(" ") || "We couldn't calculate your order.",
    );
  }

  const shopSubtotal = calculatedDraftOrder.subtotalPriceSet.shopMoney;
  const digits = currencyDigits(shopSubtotal.currencyCode);
  if (!isWithinLimit(shopSubtotal.amount, maxOrderAmount, digits)) {
    log("limit-rejected", { stage: "calculate", eligible: shopSubtotal.amount, max: maxOrderAmount });
    throw new PartialCodError(limitMessage(maxOrderAmount, shopSubtotal.currencyCode), 422, "over_limit");
  }

  // 2. Shipping must be charged: without a rate the order would ship free.
  const rates = calculatedDraftOrder.availableShippingRates ?? [];
  if (!rates.length) {
    throw new PartialCodError(
      "We couldn't calculate shipping to your default address. Please add a default shipping address to your account, or choose Full Prepaid.",
      422,
      "shipping_unavailable",
    );
  }
  const cheapest = [...rates].sort((a, b) => Number(a.price.amount) - Number(b.price.amount))[0];
  input.shippingLine = { shippingRateHandle: cheapest.handle, title: cheapest.title };

  // 3. Create the draft. Not retried after an unknown outcome (see helper).
  const created = await shopifyGraphql(admin, CREATE_MUTATION, { input }, { idempotent: false });
  const { draftOrder, userErrors } = created.draftOrderCreate;
  if (userErrors.length || !draftOrder) {
    throw new PartialCodError(userErrors.map((e) => e.message).join(" ") || "We couldn't create your order.");
  }

  // 4. Re-check the limit on the draft Shopify actually created (prices or
  //    discounts may have changed since step 1). Delete it if it's over.
  const createdShopSubtotal = draftOrder.subtotalPriceSet.shopMoney;
  if (!isWithinLimit(createdShopSubtotal.amount, maxOrderAmount, digits)) {
    await shopifyGraphql(admin, DELETE_MUTATION, { input: { id: draftOrder.id } }).catch((error) =>
      log("delete-over-limit-draft-failed", { draftOrderId: draftOrder.id, error: error.message }),
    );
    log("limit-rejected", { stage: "created", eligible: createdShopSubtotal.amount, max: maxOrderAmount });
    throw new PartialCodError(limitMessage(maxOrderAmount, createdShopSubtotal.currencyCode), 422, "over_limit");
  }

  const subtotal = draftOrder.subtotalPriceSet.presentmentMoney.amount;
  const { amount: total, currencyCode } = draftOrder.totalPriceSet.presentmentMoney;
  return {
    draftOrderId: draftOrder.id,
    draftOrderName: draftOrder.name,
    invoiceUrl: draftOrder.invoiceUrl,
    currency: currencyCode,
    advancePercentage: percentage,
    shippingIncluded: Boolean(draftOrder.shippingLine),
    eligibleAmount: createdShopSubtotal.amount,
    shopCurrency: createdShopSubtotal.currencyCode,
    ...splitAmount({ subtotal, total }, percentage, currencyCode),
  };
}

/** Maps any error from the draft-order flow to an HTTP status and safe message. */
export function toHttpError(error) {
  if (error instanceof PartialCodError) {
    return { status: error.status, body: { error: error.message, code: error.code } };
  }
  if (error?.alreadyPaid) return { status: 409, body: { error: error.message, alreadyPaid: true } };
  if (error?.name === "BusyError") return { status: 409, body: { error: error.message, code: "busy" } };
  if (error instanceof ShopifyApiError && error.transient) {
    return {
      status: 503,
      body: { error: "Shopify is busy right now. Please try again in a moment.", code: "retry" },
    };
  }
  return { status: 500, body: { error: "Something went wrong. Please try again." } };
}
