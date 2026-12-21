/* Partial COD – pure eligibility and amount logic (no DOM). Loaded before
 * partial-cod.js on the cart page and unit-tested in app/partial-cod-cart-logic.test.js.
 * The server re-checks everything (app/partial-cod.server.js); this only
 * decides what the cart page shows.
 */
(function (root) {
  "use strict";

  function fractionDigits(currency) {
    try {
      return new Intl.NumberFormat("en", { style: "currency", currency: currency }).resolvedOptions()
        .maximumFractionDigits;
    } catch (e) {
      return 2;
    }
  }

  function roundTo(value, digits) {
    var f = Math.pow(10, digits);
    return Math.round((value + Number.EPSILON) * f) / f;
  }

  /**
   * Eligible amount in the shop currency (same rule as the server): the cart
   * total, i.e. merchandise after all discounts, taxes as included in prices,
   * shipping excluded. Shopify cart amounts are in minor units (× 100).
   * For a non-shop presentment currency the amount is converted with the
   * storefront rate (Shopify.currency.rate = presentment per 1 shop unit);
   * returns null when it can't be converted (the server decides).
   */
  function eligibleShopAmount(cart, shopCurrency, rate) {
    if (!cart || typeof cart.total_price !== "number") return null;
    var amount = cart.total_price / 100;
    if (!cart.currency || cart.currency === shopCurrency) return roundTo(amount, 2);
    var r = Number(rate);
    if (!isFinite(r) || r <= 0) return null;
    return roundTo(amount / r, 2);
  }

  /** amount ≤ max, compared in minor units to avoid floating point errors. */
  function isWithinLimit(amount, maxOrderAmount) {
    return Math.round(Number(amount) * 100) <= Math.round(Number(maxOrderAmount) * 100);
  }

  /**
   * @returns {{ available: boolean, reason: null|"empty"|"config"|"login"|"over_limit", eligibleAmount: number|null }}
   */
  function evaluate(input) {
    var cart = input.cart;
    if (!cart || !(cart.item_count > 0)) return { available: false, reason: "empty", eligibleAmount: null };
    if (!input.percentage || !input.maxOrderAmount) {
      return { available: false, reason: "config", eligibleAmount: null };
    }
    var eligible = eligibleShopAmount(cart, input.shopCurrency, input.rate);
    if (eligible !== null && !isWithinLimit(eligible, input.maxOrderAmount)) {
      return { available: false, reason: "over_limit", eligibleAmount: eligible };
    }
    if (!input.loggedIn) return { available: false, reason: "login", eligibleAmount: eligible };
    return { available: true, reason: null, eligibleAmount: eligible };
  }

  /** A Partial COD selection is reset to Full Prepaid when it's no longer available. */
  function nextChoice(choice, evaluation) {
    if (choice === "partial" && !evaluation.available) return "prepaid";
    return choice === "partial" ? "partial" : "prepaid";
  }

  /**
   * Display split for the cart page (presentment currency). Shopify's deposit
   * is a percentage of the merchandise subtotal; shipping is added to the
   * balance due on delivery. Final amounts are shown in checkout.
   */
  function split(cart, percentage) {
    var digits = fractionDigits(cart.currency);
    var subtotal = cart.total_price / 100;
    var advance = roundTo((subtotal * percentage) / 100, digits);
    return { subtotal: subtotal, advance: advance, remaining: roundTo(subtotal - advance, digits) };
  }

  root.PartialCodLogic = {
    fractionDigits: fractionDigits,
    eligibleShopAmount: eligibleShopAmount,
    isWithinLimit: isWithinLimit,
    evaluate: evaluate,
    nextChoice: nextChoice,
    split: split,
  };
})(typeof window !== "undefined" ? window : this);
