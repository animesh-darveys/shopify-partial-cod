import { authenticate } from "../shopify.server";
import db from "../db.server";
import { handleDraftOrderWebhook } from "../partial-cod-orders.server";

// Partial COD: when Shopify completes a deposit draft order (customer paid the
// advance), mark it COMPLETED so it's never reused, then verify the advance on
// the created order. Idempotent: duplicate deliveries are harmless. A non-2xx
// response makes Shopify retry the webhook.
export const action = async ({ request }) => {
  const { shop, admin, payload } = await authenticate.webhook(request);
  try {
    await handleDraftOrderWebhook({ db, admin, shop }, payload);
    return new Response();
  } catch (error) {
    console.error("[partial-cod] draft_orders/update failed", { shop, error: error.message });
    return new Response("Retry", { status: 500 });
  }
};
