// Server-side helpers for the "Hide Store Credit" payment customization.
// All queries/mutations target the Admin API version configured in shopify.server.js.
import { FUNCTION_HANDLE } from "./payment-customization.shared";

export {
  DEFAULT_CONFIGURATION,
  FUNCTION_HANDLE,
  readConfiguration,
  toCustomizationGid,
  toNumericId,
} from "./payment-customization.shared";

export const CUSTOMIZATION_TITLE = "Hide Store Credit / COD";
export const METAFIELD_NAMESPACE = "$app:payment-customization";
export const METAFIELD_KEY = "function-configuration";

const PAYMENT_CUSTOMIZATION_FIELDS = `#graphql
  fragment PaymentCustomizationFields on PaymentCustomization {
    id
    title
    enabled
    shopifyFunction {
      id
      handle
    }
    metafield(namespace: "$app:payment-customization", key: "function-configuration") {
      jsonValue
    }
  }
`;

const ERROR_MESSAGES = {
  FUNCTION_NOT_FOUND:
    "The payment customization function was not found. Run `shopify app dev` or deploy the app so the function is available on this store.",
  FUNCTION_PENDING_DELETION: "The payment customization function is pending deletion.",
  MAXIMUM_ACTIVE_PAYMENT_CUSTOMIZATIONS:
    "This store already has the maximum number of active payment customizations (25). Deactivate another customization and try again.",
  MAXIMUM_PAYMENT_CUSTOMIZATIONS:
    "This store has reached the maximum number of payment customizations.",
  PAYMENT_CUSTOMIZATION_NOT_FOUND: "This payment customization no longer exists.",
  PAYMENT_CUSTOMIZATION_FUNCTION_NOT_ELIGIBLE:
    "This store is not eligible to use this payment customization function.",
  CUSTOM_APP_FUNCTION_NOT_ELIGIBLE:
    "Functions from custom apps require a Shopify Plus (or development) store.",
};

export class PaymentCustomizationError extends Error {
  constructor(messages) {
    const list = Array.isArray(messages) ? messages : [messages];
    super(list.join(" "));
    this.messages = list;
  }
}

/** Converts `PaymentCustomizationError` userErrors into readable messages. */
export function formatUserErrors(userErrors = []) {
  return userErrors.map((e) => ERROR_MESSAGES[e.code] ?? e.message);
}

/**
 * Runs an Admin GraphQL operation and normalizes transport/permission errors.
 * Authentication failures are thrown as Responses by `authenticate.admin`
 * before this point, so they are handled by the framework.
 */
async function runGraphql(admin, query, variables) {
  try {
    const response = await admin.graphql(query, { variables });
    const json = await response.json();
    if (json.errors?.length) {
      throw new PaymentCustomizationError(json.errors.map((e) => e.message));
    }
    return json.data;
  } catch (error) {
    if (error instanceof Response || error instanceof PaymentCustomizationError) throw error;
    // GraphqlQueryError from @shopify/shopify-api carries details in `body.errors`.
    const graphQLErrors = error?.body?.errors?.graphQLErrors ?? error?.body?.errors;
    const messages = Array.isArray(graphQLErrors)
      ? graphQLErrors.map((e) => e.message)
      : [error?.message ?? "Unknown error contacting Shopify."];
    if (messages.some((m) => /access denied|write_payment_customizations|read_payment_customizations/i.test(m))) {
      throw new PaymentCustomizationError(
        "The app is missing the write_payment_customizations permission. Reopen the app from Shopify admin to approve the updated access scopes.",
      );
    }
    throw new PaymentCustomizationError(messages);
  }
}

/** Returns this app's deployed function, or null if it isn't available on the store. */
export async function getFunction(admin) {
  const data = await runGraphql(
    admin,
    `#graphql
      query PaymentCustomizationFunctions {
        shopifyFunctions(first: 25, apiType: "payment_customization") {
          nodes {
            id
            handle
            title
          }
        }
      }`,
  );
  return data.shopifyFunctions.nodes.find((fn) => fn.handle === FUNCTION_HANDLE) ?? null;
}

/**
 * Finds the existing customization that uses this app's function, so a second
 * one is never created. Paginates through all payment customizations.
 */
export async function findExistingCustomization(admin, shopifyFunction) {
  if (!shopifyFunction) return null;
  let after = null;
  do {
    const data = await runGraphql(
      admin,
      `#graphql
        ${PAYMENT_CUSTOMIZATION_FIELDS}
        query ExistingPaymentCustomizations($after: String) {
          paymentCustomizations(first: 50, after: $after) {
            nodes {
              ...PaymentCustomizationFields
            }
            pageInfo {
              hasNextPage
              endCursor
            }
          }
        }`,
      { after },
    );
    const { nodes, pageInfo } = data.paymentCustomizations;
    const match = nodes.find((node) => node.shopifyFunction?.id === shopifyFunction.id);
    if (match) return match;
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (after);
  return null;
}

/** Loads a customization by GID; returns null if missing or not owned by this function. */
export async function getCustomization(admin, id) {
  const data = await runGraphql(
    admin,
    `#graphql
      ${PAYMENT_CUSTOMIZATION_FIELDS}
      query PaymentCustomization($id: ID!) {
        paymentCustomization(id: $id) {
          ...PaymentCustomizationFields
        }
      }`,
    { id },
  );
  const customization = data.paymentCustomization;
  if (!customization || customization.shopifyFunction?.handle !== FUNCTION_HANDLE) return null;
  return customization;
}

function buildInput({ hideStoreCredit, hideCod }) {
  return {
    title: CUSTOMIZATION_TITLE,
    // The customization is only active while something should be hidden,
    // so turning everything off frees one of the store's 25 active slots.
    enabled: hideStoreCredit || hideCod,
    metafields: [
      {
        namespace: METAFIELD_NAMESPACE,
        key: METAFIELD_KEY,
        type: "json",
        value: JSON.stringify({ hideStoreCredit, hideCod }),
      },
    ],
  };
}

export async function createCustomization(admin, configuration) {
  const data = await runGraphql(
    admin,
    `#graphql
      ${PAYMENT_CUSTOMIZATION_FIELDS}
      mutation CreatePaymentCustomization($input: PaymentCustomizationInput!) {
        paymentCustomizationCreate(paymentCustomization: $input) {
          paymentCustomization {
            ...PaymentCustomizationFields
          }
          userErrors {
            field
            message
            code
          }
        }
      }`,
    { input: { ...buildInput(configuration), functionHandle: FUNCTION_HANDLE } },
  );
  const { paymentCustomization, userErrors } = data.paymentCustomizationCreate;
  if (userErrors.length) throw new PaymentCustomizationError(formatUserErrors(userErrors));
  return paymentCustomization;
}

export async function updateCustomization(admin, id, configuration) {
  const data = await runGraphql(
    admin,
    `#graphql
      ${PAYMENT_CUSTOMIZATION_FIELDS}
      mutation UpdatePaymentCustomization($id: ID!, $input: PaymentCustomizationInput!) {
        paymentCustomizationUpdate(id: $id, paymentCustomization: $input) {
          paymentCustomization {
            ...PaymentCustomizationFields
          }
          userErrors {
            field
            message
            code
          }
        }
      }`,
    { id, input: buildInput(configuration) },
  );
  const { paymentCustomization, userErrors } = data.paymentCustomizationUpdate;
  if (userErrors.length) throw new PaymentCustomizationError(formatUserErrors(userErrors));
  return paymentCustomization;
}

export async function deleteCustomization(admin, id) {
  const data = await runGraphql(
    admin,
    `#graphql
      mutation DeletePaymentCustomization($id: ID!) {
        paymentCustomizationDelete(id: $id) {
          deletedId
          userErrors {
            field
            message
            code
          }
        }
      }`,
    { id },
  );
  const { deletedId, userErrors } = data.paymentCustomizationDelete;
  if (userErrors.length) throw new PaymentCustomizationError(formatUserErrors(userErrors));
  return deletedId;
}
