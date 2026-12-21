// Partial COD: Admin GraphQL helper with timeouts and safe retries.
//
// `admin.graphql` (shopify-app-react-router) throws on GraphQL errors instead of
// returning them, and its `tries` option only retries HTTP 429/503 and network
// failures. This wrapper adds:
// - a request timeout (AbortSignal),
// - retries with backoff for GraphQL THROTTLED errors (the operation was NOT
//   executed, so retrying is safe even for mutations),
// - retries for 429/503/network failures only when the operation is idempotent
//   (queries, draftOrderCalculate, tagsAdd, ...). draftOrderCreate and
//   orderCreateManualPayment are never retried after an unknown outcome.

export const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 500;

export class ShopifyApiError extends Error {
  /**
   * @param {string} message
   * @param {{ transient?: boolean, codes?: string[], cause?: unknown }} [details]
   */
  constructor(message, { transient = false, codes = [], cause } = {}) {
    super(message);
    this.name = "ShopifyApiError";
    this.transient = transient;
    this.codes = codes;
    this.cause = cause;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function graphQLErrorsOf(error) {
  const list = error?.body?.errors?.graphQLErrors ?? error?.body?.errors;
  return Array.isArray(list) ? list : [];
}

/** Classifies an error thrown by admin.graphql. */
export function classifyShopifyError(error) {
  const gqlErrors = graphQLErrorsOf(error);
  const codes = gqlErrors.map((e) => e?.extensions?.code).filter(Boolean);
  if (codes.includes("THROTTLED")) return { kind: "throttled", codes };
  if (gqlErrors.length) return { kind: "graphql", codes };

  const name = error?.name ?? error?.constructor?.name ?? "";
  if (name === "AbortError" || name === "TimeoutError") return { kind: "timeout", codes };
  if (/Throttling|MaxRetries|HttpRetriable|HttpInternal|HttpRequestError/.test(name)) {
    return { kind: "transient", codes };
  }
  const status = error?.response?.code ?? error?.response?.status ?? error?.code;
  if ([429, 500, 502, 503, 504].includes(Number(status))) return { kind: "transient", codes };
  if (/fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(error?.message ?? "")) {
    return { kind: "transient", codes };
  }
  return { kind: "unknown", codes };
}

/**
 * Runs an Admin GraphQL operation and returns `data`.
 * @param {{ graphql: Function }} admin
 * @param {string} query
 * @param {object} [variables]
 * @param {{ idempotent?: boolean, timeoutMs?: number, sleep?: (ms:number)=>Promise<void> }} [options]
 */
export async function shopifyGraphql(admin, query, variables, options = {}) {
  const { idempotent = true, timeoutMs = REQUEST_TIMEOUT_MS, sleep = defaultSleep } = options;
  let lastError;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await admin.graphql(query, {
        variables,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json = await response.json();
      // Some clients return errors instead of throwing: handle both.
      if (json?.errors?.length) {
        throw { body: { errors: { graphQLErrors: json.errors } }, message: json.errors[0]?.message };
      }
      return json.data;
    } catch (error) {
      lastError = error;
      const { kind, codes } = classifyShopifyError(error);
      const retryable = kind === "throttled" || (idempotent && (kind === "transient" || kind === "timeout"));
      if (retryable && attempt < MAX_ATTEMPTS) {
        await sleep(BASE_BACKOFF_MS * 2 ** (attempt - 1));
        continue;
      }
      const message =
        graphQLErrorsOf(error).map((e) => e?.message).filter(Boolean).join(" ") ||
        error?.message ||
        "Shopify request failed";
      throw new ShopifyApiError(message, {
        transient: kind === "throttled" || kind === "transient" || kind === "timeout",
        codes,
        cause: error,
      });
    }
  }
  throw new ShopifyApiError(lastError?.message ?? "Shopify request failed", { transient: true });
}

/** Shopify Money string → integer minor units for the currency precision. */
export function toMinorUnits(amount, digits) {
  const value = Number(amount);
  if (!Number.isFinite(value)) throw new Error(`Invalid amount: ${amount}`);
  return Math.round(value * 10 ** digits);
}

export function fromMinorUnits(minor, digits) {
  return (minor / 10 ** digits).toFixed(digits);
}

/** Number of decimal places used by a currency (INR → 2, JPY → 0). */
export function currencyDigits(currency) {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions()
      .maximumFractionDigits;
  } catch {
    return 2;
  }
}
