// Constants and pure helpers shared by the server module and the route UI.

export const FUNCTION_HANDLE = "payment-customization";
/** Settings pre-selected when creating a new customization. */
export const DEFAULT_CONFIGURATION = { hideStoreCredit: true, hideCod: true };

/**
 * What the Function does when a stored setting is missing/invalid
 * (mirrors parseConfiguration in the Function): hide Store Credit, keep COD.
 */
const STORED_FALLBACK = { hideStoreCredit: true, hideCod: false };

/** Reads the stored configuration of an existing customization. */
export function readConfiguration(customization) {
  const value = customization?.metafield?.jsonValue;
  const pick = (key) =>
    value && typeof value === "object" && typeof value[key] === "boolean"
      ? value[key]
      : STORED_FALLBACK[key];
  return { hideStoreCredit: pick("hideStoreCredit"), hideCod: pick("hideCod") };
}

/** Parses the save form's fields. */
export function configurationFromForm(formData) {
  return {
    hideStoreCredit: formData.get("hideStoreCredit") === "true",
    hideCod: formData.get("hideCod") === "true",
  };
}

/** Converts a numeric route id or a GID into a PaymentCustomization GID. */
export function toCustomizationGid(id) {
  return String(id).startsWith("gid://") ? id : `gid://shopify/PaymentCustomization/${id}`;
}

/** Extracts the numeric id used in admin URLs from a GID. */
export function toNumericId(gid) {
  return String(gid).split("/").pop();
}

export const detailsPath = (id) => `/app/payment-customization/${FUNCTION_HANDLE}/${id}`;
