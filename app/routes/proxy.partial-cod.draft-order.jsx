// Storefront → app proxy (/apps/partial-cod/draft-order) → this route.
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { getPartialCodDraftOrder, toHttpError } from "../partial-cod.server";
import { log, sweepStaleDrafts } from "../partial-cod-drafts.server";

export const loader = () => Response.json({ error: "Method not allowed" }, { status: 405 });

const MAX_BODY_BYTES = 16 * 1024;

export const action = async ({ request }) => {
  // Verifies the app proxy HMAC signature; throws a 400/401 response otherwise.
  const { admin, session } = await authenticate.public.appProxy(request);
  if (!admin || !session) {
    return Response.json({ error: "Partial COD isn't available on this store." }, { status: 503 });
  }
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  // Signed by Shopify as part of the proxy request; empty for guests.
  const customerId = new URL(request.url).searchParams.get("logged_in_customer_id") || null;

  let body;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) {
      return Response.json({ error: "Invalid request." }, { status: 413 });
    }
    body = JSON.parse(text);
  } catch {
    return Response.json({ error: "Invalid request." }, { status: 400 });
  }

  const deps = { admin, db: prisma, shop: session.shop };
  try {
    const result = await getPartialCodDraftOrder(deps, body, customerId);
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const { status, body: errorBody } = toHttpError(error);
    if (status >= 500) console.error("[partial-cod] draft order failed", error);
    return Response.json(errorBody, { status, headers: { "Cache-Control": "no-store" } });
  } finally {
    // Abandoned checkouts: retire drafts older than 24 h (throttled, background).
    sweepStaleDrafts(deps).catch((error) => log("sweep-failed", { error: error.message }));
  }
};
