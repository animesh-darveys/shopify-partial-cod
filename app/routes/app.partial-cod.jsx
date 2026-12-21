/* eslint-disable react/prop-types -- row data comes from this route's own loader; the project does not use prop-types */
// Admin: Partial COD orders. Shows the advance actually received and the
// outstanding COD balance (Shopify's figures), and records the balance as a
// manual "Cash on Delivery (COD)" payment once the courier has collected it.
import { useEffect, useRef } from "react";
import { useFetcher, useLoaderData, useRouteError } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { log, sweepStaleDrafts } from "../partial-cod-drafts.server";
import { CodBalanceError, handleOrderWebhook, recordCodBalance } from "../partial-cod-orders.server";

const ORDER_STATUSES = ["COMPLETED", "CANCELLED"];

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  await sweepStaleDrafts({ db: prisma, admin, shop: session.shop }).catch((error) =>
    log("sweep-failed", { error: error.message }),
  );

  const [orders, openDrafts] = await Promise.all([
    prisma.partialCodDraft.findMany({
      where: { shop: session.shop, status: { in: ORDER_STATUSES }, orderId: { not: null } },
      orderBy: { updatedAt: "desc" },
      take: 50,
    }),
    prisma.partialCodDraft.count({ where: { shop: session.shop, status: "ACTIVE" } }),
  ]);

  return {
    openDrafts,
    orders: orders.map((r) => ({
      orderId: r.orderId,
      orderName: r.orderName ?? r.draftOrderName,
      status: r.status,
      financialStatus: r.financialStatus,
      currency: r.shopCurrency ?? r.currency,
      orderTotal: r.orderTotal,
      amountReceived: r.amountReceived,
      amountOutstanding: r.amountOutstanding,
      advanceVerified: r.advanceVerified,
      balanceCollectedAt: r.balanceCollectedAt?.toISOString() ?? null,
    })),
  };
};

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = form.get("intent");
  const orderId = String(form.get("orderId") ?? "");
  if (!/^gid:\/\/shopify\/Order\/\d+$/.test(orderId)) {
    return { ok: false, message: "Invalid order." };
  }
  const deps = { db: prisma, admin, shop: session.shop };

  try {
    if (intent === "sync") {
      await handleOrderWebhook(deps, { admin_graphql_api_id: orderId });
      return { ok: true, message: "Order refreshed from Shopify." };
    }
    if (intent === "collect") {
      const result = await recordCodBalance(deps, orderId);
      return {
        ok: true,
        message: result.alreadyCollected
          ? `${result.orderName} has no outstanding balance.`
          : `Recorded ${result.amount} COD payment on ${result.orderName}.`,
      };
    }
    return { ok: false, message: "Unknown action." };
  } catch (error) {
    if (error instanceof CodBalanceError) return { ok: false, message: error.message };
    console.error("[partial-cod] admin action failed", error);
    return { ok: false, message: "Shopify couldn't complete the request. Please try again." };
  }
};

function money(amount, currency) {
  if (amount === null || amount === undefined) return "—";
  return `${currency ?? ""} ${Number(amount).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`.trim();
}

function statusBadge(order) {
  if (order.status === "CANCELLED") return <s-badge tone="critical">Cancelled</s-badge>;
  if (order.balanceCollectedAt) return <s-badge tone="success">COD collected</s-badge>;
  if (order.advanceVerified === false) return <s-badge tone="warning">Advance not verified</s-badge>;
  if (order.advanceVerified) return <s-badge tone="info">Awaiting COD</s-badge>;
  return <s-badge>Syncing</s-badge>;
}

function OrderRow({ order }) {
  const fetcher = useFetcher();
  const shopify = useAppBridge();
  const handled = useRef(null);
  const busy = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data && handled.current !== fetcher.data) {
      handled.current = fetcher.data;
      shopify.toast.show(fetcher.data.message, { isError: !fetcher.data.ok });
    }
  }, [fetcher.state, fetcher.data, shopify]);

  const canCollect =
    order.status === "COMPLETED" && order.advanceVerified && Number(order.amountOutstanding) > 0;
  const submit = (intent) => fetcher.submit({ intent, orderId: order.orderId }, { method: "post" });

  return (
    <s-table-row>
      <s-table-cell>{order.orderName}</s-table-cell>
      <s-table-cell>{statusBadge(order)}</s-table-cell>
      <s-table-cell>{order.financialStatus ?? "—"}</s-table-cell>
      <s-table-cell>{money(order.orderTotal, order.currency)}</s-table-cell>
      <s-table-cell>{money(order.amountReceived, order.currency)}</s-table-cell>
      <s-table-cell>{money(order.amountOutstanding, order.currency)}</s-table-cell>
      <s-table-cell>
        <s-stack direction="inline" gap="small-200">
          {canCollect ? (
            <s-button
              variant="primary"
              disabled={busy || undefined}
              onClick={() => {
                // eslint-disable-next-line no-alert
                if (window.confirm(`Record ${money(order.amountOutstanding, order.currency)} collected in cash for ${order.orderName}?`)) {
                  submit("collect");
                }
              }}
            >
              Record COD payment
            </s-button>
          ) : null}
          <s-button disabled={busy || undefined} onClick={() => submit("sync")}>
            Refresh
          </s-button>
        </s-stack>
      </s-table-cell>
    </s-table-row>
  );
}

export default function PartialCodOrders() {
  const { orders, openDrafts } = useLoaderData();

  return (
    <s-page heading="Partial COD orders">
      <s-section>
        <s-paragraph>
          Customers pay the advance online in Shopify checkout; the balance is collected in cash
          at delivery. Ship only orders tagged <s-text type="strong">partial-cod-advance-verified</s-text>.
          After the courier remits the cash, use <s-text type="strong">Record COD payment</s-text>:
          it records Shopify&apos;s outstanding balance as a &quot;Cash on Delivery (COD)&quot; payment.
        </s-paragraph>
        <s-paragraph>Open Partial COD checkouts (unpaid draft orders): {openDrafts}</s-paragraph>
      </s-section>
      <s-section padding="none">
        {orders.length ? (
          <s-table>
            <s-table-header-row>
              <s-table-header>Order</s-table-header>
              <s-table-header>Partial COD</s-table-header>
              <s-table-header>Payment status</s-table-header>
              <s-table-header>Total</s-table-header>
              <s-table-header>Received</s-table-header>
              <s-table-header>COD balance</s-table-header>
              <s-table-header>Actions</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {orders.map((order) => (
                <OrderRow key={order.orderId} order={order} />
              ))}
            </s-table-body>
          </s-table>
        ) : (
          <s-section>
            <s-paragraph>No paid Partial COD orders yet.</s-paragraph>
          </s-section>
        )}
      </s-section>
    </s-page>
  );
}

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
