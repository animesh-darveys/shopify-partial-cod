// @ts-check

/**
 * @typedef {import("../generated/api").CartPaymentMethodsTransformRunInput} CartPaymentMethodsTransformRunInput
 * @typedef {import("../generated/api").CartPaymentMethodsTransformRunResult} CartPaymentMethodsTransformRunResult
 * @typedef {{ hideStoreCredit: boolean, hideCod: boolean }} Configuration
 *
 * This Function only hides payment methods. It never sets payment terms or
 * deposits: Partial COD deposits are created exclusively as draft orders by
 * the app (app/partial-cod.server.js), where the COD limit is enforced.
 */

/**
 * Shopify exposes Store Credit (together with Shop Cash) as a single entry in
 * `paymentMethods` whose display name is "Redeemable payment method".
 * This is a display string rather than a stable identifier, so it is matched
 * exactly (case-insensitive, trimmed). Gift cards are a separate entry.
 */
export const REDEEMABLE_PAYMENT_METHOD_NAME = "redeemable payment method";

/**
 * Cash on Delivery is a manual payment method whose name the merchant controls
 * (Shopify's default is "Cash on Delivery (COD)"). Match names containing
 * "cash on delivery" or the standalone word "COD".
 */
const COD_NAME_PATTERN = /cash\s+on\s+delivery|\bcod\b/i;

/**
 * Fallback when configuration is missing/invalid: hide Store Credit (the
 * original behavior), never hide COD unless explicitly enabled.
 * @type {Configuration}
 */
const FALLBACK_CONFIGURATION = { hideStoreCredit: true, hideCod: false };

/**
 * @type {CartPaymentMethodsTransformRunResult}
 */
const NO_CHANGES = {
  operations: [],
};

/**
 * Parses the merchant configuration stored in the payment customization
 * metafield. Each setting falls back independently, so the Function never throws.
 *
 * @param {string | null | undefined} value
 * @returns {Configuration}
 */
export function parseConfiguration(value) {
  /** @type {any} */
  let parsed = null;
  if (value) {
    try {
      parsed = JSON.parse(value);
    } catch {
      // Invalid JSON: use fallbacks.
    }
  }
  const pick = (/** @type {"hideStoreCredit" | "hideCod"} */ key) =>
    parsed && typeof parsed === "object" && typeof parsed[key] === "boolean"
      ? parsed[key]
      : FALLBACK_CONFIGURATION[key];

  return { hideStoreCredit: pick("hideStoreCredit"), hideCod: pick("hideCod") };
}

/** @param {string} name */
export const isStoreCredit = (name) =>
  name.trim().toLowerCase() === REDEEMABLE_PAYMENT_METHOD_NAME;

/** @param {string} name */
export const isCashOnDelivery = (name) => COD_NAME_PATTERN.test(name);

/**
 * @param {CartPaymentMethodsTransformRunInput} input
 * @returns {CartPaymentMethodsTransformRunResult}
 */
export function cartPaymentMethodsTransformRun(input) {
  const configuration = parseConfiguration(
    input?.paymentCustomization?.metafield?.value,
  );

  if (!configuration.hideStoreCredit && !configuration.hideCod) {
    return NO_CHANGES;
  }

  const operations = (input?.paymentMethods ?? [])
    .filter((method) => {
      if (typeof method?.name !== "string") return false;
      return (
        (configuration.hideStoreCredit && isStoreCredit(method.name)) ||
        (configuration.hideCod && isCashOnDelivery(method.name))
      );
    })
    .map((method) => ({
      paymentMethodHide: {
        paymentMethodId: method.id,
      },
    }));

  return operations.length ? { operations } : NO_CHANGES;
}
