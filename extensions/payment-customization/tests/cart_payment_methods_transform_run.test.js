import { describe, test, expect } from "vitest";
import {
  cartPaymentMethodsTransformRun,
  isCashOnDelivery,
  parseConfiguration,
} from "../src/cart_payment_methods_transform_run";

const CREDIT_CARD = { id: "gid://shopify/PaymentCustomizationPaymentMethod/1", name: "Credit card" };
const STORE_CREDIT = { id: "gid://shopify/PaymentCustomizationPaymentMethod/2", name: "Redeemable payment method" };
const COD = { id: "gid://shopify/PaymentCustomizationPaymentMethod/3", name: "Cash on Delivery (COD)" };
const GIFT_CARD = { id: "gid://shopify/PaymentCustomizationPaymentMethod/4", name: "Gift card" };
const BANK = { id: "gid://shopify/PaymentCustomizationPaymentMethod/5", name: "Bank Deposit" };

const config = (value) => ({ metafield: value === undefined ? null : { value } });
const settings = (s) => config(JSON.stringify(s));
const STORE_CREDIT_ONLY = settings({ hideStoreCredit: true, hideCod: false });
const COD_ONLY = settings({ hideStoreCredit: false, hideCod: true });
const BOTH = settings({ hideStoreCredit: true, hideCod: true });

const run = (paymentMethods, paymentCustomization = STORE_CREDIT_ONLY) =>
  cartPaymentMethodsTransformRun({ paymentMethods, paymentCustomization });

const hiddenIds = (result) =>
  result.operations.map((op) => op.paymentMethodHide?.paymentMethodId);

describe("Store Credit", () => {
  test("1. hides the redeemable (Store Credit) payment method when present", () => {
    expect(run([STORE_CREDIT])).toEqual({
      operations: [{ paymentMethodHide: { paymentMethodId: STORE_CREDIT.id } }],
    });
  });

  test("2. returns no operations when the redeemable method is absent", () => {
    expect(run([CREDIT_CARD, COD])).toEqual({ operations: [] });
  });

  test("3. never hides Credit Card", () => {
    expect(hiddenIds(run([CREDIT_CARD, STORE_CREDIT, COD], BOTH))).not.toContain(CREDIT_CARD.id);
    expect(run([CREDIT_CARD], BOTH)).toEqual({ operations: [] });
  });

  test("4. does not hide COD while hideCod is off", () => {
    expect(hiddenIds(run([COD, STORE_CREDIT]))).not.toContain(COD.id);
    expect(run([COD])).toEqual({ operations: [] });
  });

  test("5. with multiple methods and only Store Credit enabled, only it is hidden", () => {
    const result = run([CREDIT_CARD, STORE_CREDIT, COD, GIFT_CARD]);
    expect(hiddenIds(result)).toEqual([STORE_CREDIT.id]);
  });

  test("6. empty payment methods array returns no operations", () => {
    expect(run([], BOTH)).toEqual({ operations: [] });
  });

  test("matches the redeemable name case-insensitively but exactly", () => {
    expect(hiddenIds(run([{ id: "x", name: "  REDEEMABLE Payment Method " }]))).toEqual(["x"]);
    expect(run([{ id: "y", name: "Redeemable payment method (other)" }])).toEqual({ operations: [] });
  });
});

describe("Cash on Delivery", () => {
  test("hides COD when hideCod is on", () => {
    expect(run([CREDIT_CARD, COD], COD_ONLY)).toEqual({
      operations: [{ paymentMethodHide: { paymentMethodId: COD.id } }],
    });
  });

  test("hideCod alone does not hide Store Credit", () => {
    expect(hiddenIds(run([STORE_CREDIT, COD], COD_ONLY))).toEqual([COD.id]);
  });

  test("both settings hide exactly Store Credit and COD", () => {
    const result = run([CREDIT_CARD, STORE_CREDIT, COD, GIFT_CARD, BANK], BOTH);
    expect(hiddenIds(result)).toEqual([STORE_CREDIT.id, COD.id]);
  });

  test("no operations when COD is absent", () => {
    expect(run([CREDIT_CARD, GIFT_CARD], COD_ONLY)).toEqual({ operations: [] });
  });

  test.each(["Cash on Delivery (COD)", "Cash On Delivery", "COD", "Pay via COD", "cash  on delivery"])(
    "recognises %s as COD",
    (name) => expect(isCashOnDelivery(name)).toBe(true),
  );

  test.each(["Credit card", "Bank Deposit", "Money Order", "Codice fiscale", "Gift card", "Redeemable payment method"])(
    "does not treat %s as COD",
    (name) => expect(isCashOnDelivery(name)).toBe(false),
  );
});

describe("7. invalid or missing configuration is handled safely", () => {
  const cases = {
    "missing metafield": config(undefined),
    "invalid JSON": config("{not json"),
    "JSON null": config("null"),
    "wrong types": settings({ hideStoreCredit: "yes", hideCod: "yes" }),
    "empty object": config("{}"),
  };
  for (const [name, paymentCustomization] of Object.entries(cases)) {
    test(`${name}: hides Store Credit, keeps COD, does not throw`, () => {
      expect(() => run([CREDIT_CARD, STORE_CREDIT, COD], paymentCustomization)).not.toThrow();
      expect(hiddenIds(run([CREDIT_CARD, STORE_CREDIT, COD], paymentCustomization))).toEqual([STORE_CREDIT.id]);
    });
  }

  test("legacy configuration without hideCod keeps COD visible", () => {
    expect(hiddenIds(run([STORE_CREDIT, COD], settings({ hideStoreCredit: true })))).toEqual([STORE_CREDIT.id]);
  });

  test("missing paymentCustomization / paymentMethods does not throw", () => {
    expect(cartPaymentMethodsTransformRun({})).toEqual({ operations: [] });
  });

  test("both settings off returns no operations", () => {
    expect(run([STORE_CREDIT, COD], settings({ hideStoreCredit: false, hideCod: false }))).toEqual({ operations: [] });
  });
});

describe("parseConfiguration", () => {
  test("defaults", () => {
    expect(parseConfiguration(null)).toEqual({ hideStoreCredit: true, hideCod: false });
  });
  test("reads a valid configuration", () => {
    expect(parseConfiguration('{"hideStoreCredit":false,"hideCod":true}')).toEqual({ hideStoreCredit: false, hideCod: true });
  });
  test("each key falls back independently", () => {
    expect(parseConfiguration('{"hideCod":true}')).toEqual({ hideStoreCredit: true, hideCod: true });
  });
});

describe("no payment terms (Partial COD is draft-order only)", () => {
  test("never sets payment terms, even with a leftover deposit setting or payment_plan attribute", () => {
    const leftover = settings({ hideStoreCredit: true, hideCod: true, depositPercentage: 10, depositTrigger: "FULFILLMENT_CREATED" });
    const result = cartPaymentMethodsTransformRun({
      paymentMethods: [CREDIT_CARD, STORE_CREDIT, COD],
      paymentCustomization: leftover,
      cart: { paymentPlan: { value: "partial_cod" } },
    });
    expect(result.operations.every((op) => Object.keys(op).length === 1 && op.paymentMethodHide)).toBe(true);
    expect(hiddenIds(result)).toEqual([STORE_CREDIT.id, COD.id]);
  });

  test("Full Prepaid methods stay visible while native COD is hidden", () => {
    const result = run([CREDIT_CARD, GIFT_CARD, BANK, COD], COD_ONLY);
    expect(hiddenIds(result)).toEqual([COD.id]);
  });
});
