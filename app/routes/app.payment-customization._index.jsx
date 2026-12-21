import { authenticate } from "../shopify.server";
import {
  FUNCTION_HANDLE,
  PaymentCustomizationError,
  findExistingCustomization,
  getFunction,
  toNumericId,
} from "../payment-customization.server";

// Entry point used by the app navigation: opens the existing customization,
// or the create page if none exists yet (never creates duplicates).
export const loader = async ({ request }) => {
  const { admin, redirect } = await authenticate.admin(request);
  let target = "new";

  try {
    const existing = await findExistingCustomization(admin, await getFunction(admin));
    if (existing) target = toNumericId(existing.id);
  } catch (error) {
    if (!(error instanceof PaymentCustomizationError)) throw error;
    // The details page will surface the error to the merchant.
  }

  return redirect(`/app/payment-customization/${FUNCTION_HANDLE}/${target}`);
};
