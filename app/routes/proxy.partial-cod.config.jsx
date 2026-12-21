// Storefront → app proxy (/apps/partial-cod/config) → this route.
// Public, non-sensitive settings the cart page needs to render the options.
import { authenticate } from "../shopify.server";
import { getAdvancePercentage, getMaxOrderAmount } from "../partial-cod.server";

export const loader = async ({ request }) => {
  const { session } = await authenticate.public.appProxy(request);
  if (!session) {
    return Response.json({ error: "Partial COD isn't available on this store." }, { status: 503 });
  }
  return Response.json(
    {
      advancePercentage: getAdvancePercentage(),
      // In the shop currency; compared with the cart total (see §6 of the guide).
      maxOrderAmount: getMaxOrderAmount(),
      loginRequired: true,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
};
