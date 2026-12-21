import { authenticate } from "../shopify.server";
import db from "../db.server";
import { handleOrderWebhook } from "../partial-cod-orders.server";

// Partial COD: keeps payment status, amounts, cancellation and refunds of
// Partial COD orders in sync. Other orders are ignored without API calls.
export const action = async ({ request }) => {
  const { shop, admin, payload } = await authenticate.webhook(request);
  try {
    await handleOrderWebhook({ db, admin, shop }, payload);
    return new Response();
  } catch (error) {
    console.error("[partial-cod] orders/updated failed", { shop, error: error.message });
    return new Response("Retry", { status: 500 });
  }
};
