// Cart page eligibility logic (extensions/partial-cod-cart/assets/partial-cod-logic.js),
// loaded exactly as the browser runs it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, test } from "vitest";

const source = readFileSync(
  fileURLToPath(new URL("../extensions/partial-cod-cart/assets/partial-cod-logic.js", import.meta.url)),
  "utf8",
);
const context = vm.createContext({});
vm.runInContext(source, context);
const Logic = context.PartialCodLogic;

const cart = (rupees, extra = {}) => ({
  item_count: 1,
  currency: "INR",
  total_price: Math.round(rupees * 100), // Shopify cart amounts are in paise
  ...extra,
});
const evaluate = (c, extra = {}) =>
  Logic.evaluate({ cart: c, percentage: 10, maxOrderAmount: "49999", loggedIn: true, shopCurrency: "INR", ...extra });

describe("COD limit on the cart page", () => {
  test.each([
    [49998, true],
    [49999, true],
    [49999.01, false],
    [50000, false],
  ])("cart total ₹%s → Partial COD available: %s", (rupees, available) => {
    const result = evaluate(cart(rupees));
    expect(result.available).toBe(available);
    if (!available) expect(result.reason).toBe("over_limit");
  });

  test("cart increased from ₹49,999 to ₹50,000 resets Partial COD to Full Prepaid", () => {
    expect(Logic.nextChoice("partial", evaluate(cart(49999)))).toBe("partial");
    expect(Logic.nextChoice("partial", evaluate(cart(50000)))).toBe("prepaid");
  });

  test("Full Prepaid is never changed, whatever the cart value", () => {
    expect(Logic.nextChoice("prepaid", evaluate(cart(1)))).toBe("prepaid");
    expect(Logic.nextChoice("prepaid", evaluate(cart(10_000_000)))).toBe("prepaid");
  });

  test("other presentment currencies are converted to the shop currency with the storefront rate", () => {
    // £480 at 0.0096 GBP per INR = ₹50,000 → over the limit
    expect(evaluate(cart(480, { currency: "GBP" }), { rate: "0.0096" }).reason).toBe("over_limit");
    expect(evaluate(cart(479, { currency: "GBP" }), { rate: "0.0096" }).available).toBe(true);
    // Unknown rate: the cart page can't decide, so the server does.
    expect(evaluate(cart(480, { currency: "GBP" }), { rate: undefined }).eligibleAmount).toBeNull();
  });
});

describe("other availability rules", () => {
  test("guests must log in", () => {
    expect(evaluate(cart(1000), { loggedIn: false })).toMatchObject({ available: false, reason: "login" });
  });

  test("the limit message wins over the login message", () => {
    expect(evaluate(cart(60000), { loggedIn: false }).reason).toBe("over_limit");
  });

  test("empty cart or missing configuration → unavailable", () => {
    expect(evaluate(cart(0, { item_count: 0 })).reason).toBe("empty");
    expect(evaluate(null).reason).toBe("empty");
    expect(evaluate(cart(1000), { maxOrderAmount: null }).reason).toBe("config");
    expect(evaluate(cart(1000), { percentage: null }).reason).toBe("config");
  });
});

describe("display split", () => {
  test("10% now, rest on delivery, rounded to paise", () => {
    expect(Logic.split(cart(5125), 10)).toMatchObject({ advance: 512.5, remaining: 4612.5 });
    expect(Logic.split(cart(1025.05), 10)).toMatchObject({ advance: 102.51, remaining: 922.54 });
  });
});
