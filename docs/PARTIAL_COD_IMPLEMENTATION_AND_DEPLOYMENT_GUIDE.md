# Partial COD: Implementation and Deployment Guide

Status: development-store implementation, audited 18 December 2026. **Not deployed to production.**
Applies to the code in this repository (`test-app`, Shopify React Router template, Admin API `2026-07`).

---

## 1. Project Overview

Customers choose one of two payment options on the cart page:

| Option | What the customer pays online | What is paid at delivery |
|---|---|---|
| **Full Prepaid** | 100% in the normal Shopify checkout | Nothing |
| **Partial COD** | A 10% advance, in Shopify-hosted checkout | The balance, in cash to the delivery partner |

Partial COD is built with **native Shopify draft orders with a deposit**. The app creates a draft order with `deposit: { percentage: 10 }` and "Due on fulfillment" payment terms, then sends the customer to that draft's Shopify invoice checkout. Shopify charges the advance through the store's existing payment gateway. When payment succeeds, the order is created as *Partially paid*, and the outstanding balance is collected in cash at delivery. Once the cash is remitted, the app records it with `orderCreateManualPayment`.

No external payment gateway or custom payment page is involved. The customer never leaves Shopify-hosted pages for payment.

Components:

| Component | Path |
|---|---|
| Cart page options (theme app embed) | `extensions/partial-cod-cart/` |
| Cart page eligibility logic (pure, unit tested) | `extensions/partial-cod-cart/assets/partial-cod-logic.js` |
| Draft order creation, COD limit, validation | `app/partial-cod.server.js` |
| Draft lifecycle, idempotency, locking, sweep | `app/partial-cod-drafts.server.js` |
| Payment verification, order sync, COD balance | `app/partial-cod-orders.server.js` |
| Admin GraphQL helper (timeouts, retries) | `app/partial-cod-shopify.server.js` |
| Storefront endpoints (app proxy) | `app/routes/proxy.partial-cod.config.jsx`, `app/routes/proxy.partial-cod.draft-order.jsx` |
| Webhooks | `app/routes/webhooks.draft_orders.update.jsx`, `app/routes/webhooks.orders.updated.jsx` |
| Admin page "Partial COD orders" | `app/routes/app.partial-cod.jsx` |
| Health check | `app/routes/healthz.jsx` |
| Hide native COD (payment customization Function) | `extensions/payment-customization/` |
| Database models | `prisma/schema.prisma` (`PartialCodDraft`, `PartialCodLock`) |
| PM2 process file | `ecosystem.config.cjs` |

---

## 2. Business Requirements

1. Only two options: **Full Prepaid** and **Partial COD**. Full COD is not offered anywhere:
   - the native "Cash on Delivery (COD)" method is hidden in every checkout by the payment customization Function (`hideCod: true`);
   - the cart page has no Full COD option.
2. Full Prepaid is the theme's unchanged checkout. The app does not intercept it.
3. Partial COD: a 10% advance is paid online, and the rest is collected at delivery.
4. An order exists only after the advance payment succeeds. Shopify creates the order when the draft invoice checkout completes.
5. Partial COD is available only for orders up to **₹49,999**. The rule is in §6.
6. No duplicate draft orders or orders from repeated clicks, refreshes, concurrent requests or duplicate webhooks.

---

## 3. Payment Flow Architecture

```
Cart page (theme app embed)
   │  Full Prepaid ──────────────► theme checkout (unchanged) ──► Shopify checkout, 100%
   │
   │  Partial COD (logged in, ≤ ₹49,999)
   ▼
POST /apps/partial-cod/draft-order        (Shopify app proxy, HMAC-signed, logged_in_customer_id)
   ▼
app/routes/proxy.partial-cod.draft-order.jsx
   ▼
getPartialCodDraftOrder()  ── validate body ─ require customer ─ lock session ─ reuse or create
   │   PartialCodContext        (shop currency, payment terms template, variant availability)
   │   PartialCodCalculate      (draftOrderCalculate: eligible subtotal + shipping rates)
   │   COD limit check          (Shopify's subtotal, shop currency)
   │   PartialCodDraftOrderCreate (deposit 10%, Due on fulfillment, cheapest rate)
   │   COD limit re-check on the created draft (deleted if over)
   ▼
{ invoiceUrl } ──► customer pays the advance in Shopify invoice checkout (existing gateway)
   ▼
Shopify creates the order (Partially paid) ──► draft_orders/update webhook
   ▼
handleDraftOrderWebhook(): record COMPLETED ─ read order ─ verify advance ─ tag order
   ▼
Delivery: courier collects cash ──► Admin › Partial COD orders › "Record COD payment"
   ▼
recordCodBalance(): orderCreateManualPayment (Shopify's outstanding balance) ──► Paid
```

---

## 4. Full Prepaid Flow

- The cart page shows **Full Prepaid** (default). The script does not intercept the checkout button when it is selected.
- The customer goes to the standard Shopify checkout and pays 100% with the store's existing gateways.
- The payment customization Function only hides native COD and, if configured, Store Credit. It sets no payment terms or deposits. Payment terms in checkout come only from Partial COD draft orders.
- Express checkout buttons on product or cart pages are always Full Prepaid.

## 5. Partial COD Flow

1. **Cart page.** Partial COD is selectable only when:
   - the configuration loaded from `/apps/partial-cod/config`,
   - the customer is logged in,
   - the eligible amount is ≤ the limit.

   Otherwise it is shown disabled with the reason: *"Log in to use Partial COD"*, or *"available only for orders up to ₹49,999"*. The selection is kept per browser tab (`sessionStorage`).
2. **Re-validation.** On every cart change (theme `cart:update` event and DOM changes), the script re-reads `/cart.js`. A Partial COD selection that is no longer eligible is reset to Full Prepaid with a notice. On click, the cart is fetched again and re-checked.
3. **Request.** The browser sends only `cartToken`, `currency`, `items[{variantId, quantity}]` and the applied `discountCodes`. It never sends amounts.
4. **Server.** The steps in §3. Errors are returned as `{ error, code }`, where `code` is `login_required`, `over_limit`, `shipping_unavailable`, `busy` or `retry`.
5. **Invoice checkout.** The customer pays the advance. Shopify creates the order only if the payment succeeds. A failed or cancelled payment leaves the draft open: no order, and nothing recorded.
6. **After payment.** The webhook verifies the advance and tags the order (§12).
7. **Delivery.** The balance is recorded from the admin page (§7).

---

## 6. ₹49,999 COD Eligibility Rule

**Rule:** Partial COD is allowed when **eligible amount ≤ `PARTIAL_COD_MAX_ORDER_AMOUNT`** (default `49999`, in the shop currency, INR).

**Eligible amount** = the merchandise subtotal **after all discounts** (line, order and automatic discounts, and discount codes), in the **shop currency**, as calculated by Shopify:

| Component | Included? | Why |
|---|---|---|
| Item prices | Yes | |
| Discounts | Yes, deducted | |
| Taxes (GST) | Yes, as included in prices | The store's prices include tax (`taxesIncluded: true`), so the subtotal already contains GST |
| Shipping | **No** | Same base Shopify uses for the deposit. Shipping is not known on the cart page. |

The same amount is used everywhere:

| Where | Field used |
|---|---|
| Cart page | `/cart.js` → `total_price` (merchandise after discounts; shipping is not in the cart). Converted to the shop currency with `Shopify.currency.rate` when the customer browses in another currency. |
| Server, before creating | `draftOrderCalculate` → `subtotalPriceSet.shopMoney` |
| Server, after creating | `draftOrderCreate` → `draftOrder.subtotalPriceSet.shopMoney`. If over the limit (prices changed in between), the draft is deleted and the request rejected. |

Boundary values, with automated tests: ₹49,998 allowed, ₹49,999 allowed, ₹49,999.01 rejected, ₹50,000 rejected. Comparisons are done in integer minor units (paise).

> **Business confirmation needed:** if the limit must include shipping, change only `isWithinLimit` usage in `createDraftOrder` to use the draft total. The cart page can't know shipping, so boundary carts would then be rejected by the server with the "over the limit" message instead of being disabled on the cart page.

Bypass protection:
- Direct calls to the endpoint must be signed by Shopify's app proxy.
- Amounts in the request body are ignored.
- The limit is checked against Shopify's calculation twice.
- A cart changed after a draft was created gets a new fingerprint. The old draft is superseded, and a new draft is created only if the new cart passes the limit.
- The payment customization Function never applies deposits, so the standard checkout can't be used to get a deposit order around the limit.

---

## 7. Advance and Remaining Balance Calculation

**Advance (what Shopify charges):** `deposit.percentage` × eligible subtotal. Verified on dev-store order **#1085**: subtotal ₹4,900 (after a ₹225 discount, GST included) plus ₹100 shipping, total ₹5,000. Shopify charged **₹490**, not ₹500, so the **deposit excludes shipping**.

**Remaining COD balance:** always Shopify's `totalOutstandingSet` on the order. It equals order total − amount received (₹5,000 − ₹490 = **₹4,510** on #1085). The app never computes the collected amount from the percentage.

**Display amounts** (cart page and API response) are estimates:
- `advance = round(subtotal × 10%)`, `remaining = total − advance`, rounded to the currency's minor unit (`Intl.NumberFormat` digits: INR 2, JPY 0).
- The cart page note says shipping is added to the amount paid on delivery.

**Recording the balance:** `orderCreateManualPayment(id, paymentMethodName: "Cash on Delivery (COD)")` **without an amount**, which records exactly Shopify's outstanding balance. On #1085 this recorded ₹4,510, and the order became **Paid** (₹5,000 received, ₹0 outstanding).

**Taxes:** included in prices on this store, so they are inside both the advance base and the total. If the store ever switches to tax-exclusive prices, re-verify the deposit base with a test order before relying on the displayed estimate. Verification uses actual received amounts, so it stays correct.

---

## 8. Draft Order Lifecycle

`PartialCodDraft.status`:

| Status | Meaning | Shopify draft |
|---|---|---|
| `ACTIVE` | Open, unpaid, reusable for the same customer and cart for 24 hours | Open |
| `SUPERSEDED` | The customer changed the cart | Tagged `partial-cod-superseded`, or deleted (see below) |
| `EXPIRED` | Unpaid after 24 hours (abandoned checkout) | Tagged `partial-cod-expired`, or deleted |
| `INVALID` | Draft deleted in Shopify or in an unexpected state | n/a |
| `COMPLETED` | Paid; an order exists | Completed |
| `CANCELLED` | The order was cancelled in Shopify | Completed |

- **Before retiring** a stale draft, the app reads it from Shopify. If it was paid (for example the webhook was missed), the record becomes `COMPLETED` instead.
- **`PARTIAL_COD_DELETE_STALE_DRAFTS=true`** deletes superseded and expired *open* drafts with `draftOrderDelete`, so their invoice links can no longer be paid. **Recommended for production.** The default `false` only tags them, which is how the development store was run, to preserve test data.
- **Abandoned checkouts:** `sweepStaleDrafts` retires `ACTIVE` drafts older than 24 hours:
  - at most 10 per run, at most once every 10 minutes per shop and process;
  - it runs in the background after each storefront draft request and when the admin page loads;
  - it skips sessions with a live request (lock held).

## 9. Database Architecture and Models

The database is SQLite through Prisma (`prisma/schema.prisma`, `datasource db { url = "file:dev.sqlite" }`, so the file is `prisma/dev.sqlite`). PostgreSQL is **not required** by the current code; see §22 for switching.

**`PartialCodDraft`**: one row per draft created.

| Group | Fields |
|---|---|
| Identity | `id`, `shop`, `sessionKey` (sha256 of shop + customer id), `fingerprint` (sha256 of the sorted lines, currency, upper-cased sorted codes, customer and %) |
| Draft | `draftOrderId` (unique), `draftOrderName`, `invoiceUrl`, `status`, `expiresAt` |
| Display amounts | `currency`, `total`, `advance`, `remaining`, `advancePercentage`, `shippingIncluded` |
| Limit | `subtotal`, `eligibleAmount`, `shopCurrency` |
| Order snapshot, all from Shopify in the shop currency | `orderId`, `orderName`, `financialStatus`, `orderTotal`, `amountReceived`, `amountOutstanding`, `amountRefunded`, `advanceVerified`, `balanceCollectedAt`, `cancelledAt`, `lastSyncedAt` |
| Indexes | `[shop, sessionKey, status]`, `[shop, orderId]`, `[shop, status, expiresAt]` |

**`PartialCodLock`**: `@@id([shop, sessionKey])`, `token`, `expiresAt` (60 s).
- Serialises draft requests per customer, and COD recording per order (key = sha256 of the order id).
- Acquired by `INSERT`. On a unique violation, a stale lock is taken over atomically with `UPDATE ... WHERE expiresAt < now`. Released by `DELETE ... WHERE token = mine`.

**Migrations** (`prisma/migrations/`), all additive:
- `20240530213853_create_session_table` (template)
- `20261218120410_partial_cod_drafts` (create tables)
- `20261218150000_partial_cod_order_sync` (add nullable columns and two indexes; existing rows untouched)

No customer PII is stored: only hashed session keys and Shopify ids and amounts.

## 10. Shopify API and GraphQL Operations

Admin API `2026-07` (`ApiVersion.July26`). Every operation was validated against the 2026-07 Admin schema.

| Operation | Type | Purpose | Retried on transient error? |
|---|---|---|---|
| `PartialCodContext` | query | Shop currency, presentment currencies, "Due on fulfillment" template, variant availability | Yes |
| `PartialCodCalculate` | `draftOrderCalculate` | Eligible subtotal and shipping rates for the customer's default address. No side effects. | Yes |
| `PartialCodDraftOrderCreate` | `draftOrderCreate` | Deposit draft | **THROTTLED only** |
| `PartialCodDraftOrderDelete` | `draftOrderDelete` | Removes a draft that came out over the limit | Yes |
| `PartialCodDraftState` | query | Open, completed or deleted? | Yes |
| `PartialCodTagStale` / `PartialCodDeleteStale` | `tagsAdd` / `draftOrderDelete` | Retire stale drafts | Yes |
| `PartialCodOrder` | query | Order snapshot for verification and sync | Yes |
| `PartialCodOrderTagsAdd` / `PartialCodOrderTagsRemove` | `tagsAdd` / `tagsRemove` | Status tags on the order | Yes |
| `PartialCodCollectBalance` | `orderCreateManualPayment` | Record the COD balance | **THROTTLED only** |

Draft input:
- `lineItems`, `presentmentCurrencyCode`, `discountCodes`, `acceptAutomaticDiscounts: true`;
- `purchasingEntity.customerId`, `useCustomerDefaultAddress: true`;
- `paymentTerms.paymentTermsTemplateId` ("Due on fulfillment"), `deposit.percentage`;
- `shippingLine.shippingRateHandle` (the cheapest available rate);
- `tags: ["partial-cod"]`, a note, and `customAttributes` (`payment_type=PARTIAL_COD`, `advance_percentage`).

Scopes (`shopify.app.toml`): `write_products, write_metaobjects, write_metaobject_definitions, write_payment_customizations, write_draft_orders, write_orders, write_payment_terms, write_app_proxy`.
- **Protected customer data** (Level 1, plus name, email, phone and address) must be approved for the app in the Dev Dashboard. Draft orders with customers, `draftOrderCalculate` and order webhooks need it.
- `read_customers` is not needed.

## 11. Webhook Architecture

Declared in `shopify.app.toml` (applied by `shopify app dev` and `shopify app deploy`):

| Topic | Route | Handler |
|---|---|---|
| `draft_orders/update` | `/webhooks/draft_orders/update` | `handleDraftOrderWebhook`: when `status = completed` or `order_id` is set, marks the record COMPLETED, reads the order, verifies the advance, writes the snapshot and tags the order |
| `orders/updated` | `/webhooks/orders/updated` | `handleOrderWebhook`: only for orders that have a `PartialCodDraft` row (one indexed DB lookup, no API call otherwise). Re-reads the order and syncs payment status, amounts, cancellation and refunds. |
| `app/uninstalled`, `app/scopes_update` | template routes | unchanged |

- All handlers authenticate with `authenticate.webhook` (HMAC).
- They are **idempotent**: `updateMany` to the same state, and tags are only added or removed when different. That stops our own tag changes from looping through `orders/updated`.
- They return **500 on failure**, so Shopify retries, for example when the order isn't readable yet.
- Duplicate deliveries are harmless (tested).

## 12. Payment Verification

The app never assumes the deposit was paid. After the draft completes, it reads the order (`displayFinancialStatus`, `totalReceivedSet`, `totalOutstandingSet`, `totalRefundedSet`, `cancelledAt`) and computes:

```
expected = round(eligibleAmount × advancePercentage / 100)     (minor units, shop currency)
verified = status ∈ {PARTIALLY_PAID, PAID} AND received > 0 AND received + tolerance ≥ expected
tolerance = max(1 minor unit, 1% of expected)                     (currency-conversion rounding)
```

| Result | Order tag | Record |
|---|---|---|
| Verified | `partial-cod-advance-verified` | `advanceVerified = true` |
| Not verified (pending, too small, etc.) | `partial-cod-advance-unverified` (logged as `advance-unverified`) | `advanceVerified = false` |
| Balance recorded and order Paid | `partial-cod-balance-collected` | `balanceCollectedAt` set |

**Operational rule: ship only orders tagged `partial-cod-advance-verified`.** The admin page refuses to record COD for unverified orders.

## 13. Duplicate Prevention and Idempotency

| Risk | Protection |
|---|---|
| Repeated clicks, refresh, back button | Same customer and same fingerprint reuses the open draft (checked against Shopify first) |
| Simultaneous requests | Per-customer DB lock. Only the first creates; the others wait (up to 10 s) and reuse. After that, 409 `busy`. |
| Crashed request holding the lock | Lock expires after 60 s and is taken over atomically |
| Cart changed | New fingerprint: the old draft is superseded (tagged or deleted), then a new one is created |
| Paying twice for the same cart | A COMPLETED record with the same fingerprint within 24 h, or a paid draft found in Shopify, returns 409 `alreadyPaid` |
| Paying an old, superseded invoice | With `PARTIAL_COD_DELETE_STALE_DRAFTS=true` the old draft is deleted in Shopify. Otherwise it remains payable (tagged), and the payment is detected and recorded as COMPLETED. |
| Duplicate webhooks | Idempotent updates (§11) |
| COD recorded twice | Per-order lock, outstanding re-read inside the lock, `orderCreateManualPayment` never auto-retried, outstanding 0 means no-op |
| `draftOrderCreate` timeout | Not retried, since it could create a second draft. The customer retries. A draft created during a timeout is never stored or given to the customer. |

## 14. Error Handling and Retry Strategy

- `shopifyGraphql` (`app/partial-cod-shopify.server.js`):
  - 15 s timeout per call;
  - up to 3 attempts with 500 ms and 1 s backoff;
  - **THROTTLED** GraphQL errors are always retried, because the operation didn't run;
  - HTTP 429/5xx, network errors and timeouts are retried only for idempotent operations.
- HTTP mapping (`toHttpError`):
  - validation → 400/401/422 with a customer message and `code`;
  - already paid or busy → 409;
  - transient Shopify failure → 503 `retry`;
  - anything else → 500 with a generic message (details logged).
- A DB or Shopify failure inside the lock releases the lock (tested) and stores nothing.
- The cart page shows server messages inline. If `/config` fails, Partial COD is disabled ("temporarily unavailable") and Full Prepaid keeps working.

## 15. Refund and Cancellation Handling

- **Cancellation** (`orders/updated` with `cancelledAt`): record → `CANCELLED`, `cancelledAt` and `amountRefunded` stored, unverified tag not added. COD can't be recorded on it. A cancelled order no longer blocks the customer from ordering the same cart again. A later `draft_orders/update` doesn't reopen it.
- **Refunds:** done by staff in Shopify admin (the app never refunds automatically). `orders/updated` stores `financialStatus` (for example `PARTIALLY_REFUNDED` or `REFUNDED`) and `amountRefunded`.
- **Refunding the advance** on cancellation: use Shopify admin › Order › Refund. It goes back through the original gateway.

## 16. Security Considerations

- **Storefront endpoints:**
  - only reachable via the Shopify app proxy (`authenticate.public.appProxy` verifies the HMAC);
  - an unsigned direct call returns 400;
  - the `logged_in_customer_id` from the signed request is used, and a value forged in the storefront URL is overwritten by Shopify (tested live: 401);
  - the customer id is checked to be numeric.
- **Body:** ≤ 16 KB, ≤ 50 lines, quantity 1–100 per variant after merging, ≤ 5 codes, 3-letter currency. Amounts are ignored.
- **All amounts** come from Shopify. The secret key is only in server env vars. No payment credentials are handled by the app.
- **Guests can't create drafts.** This prevents unauthenticated draft spam and free-shipping drafts.
- **Admin page and actions** use `authenticate.admin`. The order id format is validated, and only orders with this shop's `PartialCodDraft` row can be collected.
- **Webhooks:** HMAC verified. Logs never include customer data; session keys are truncated.
- **`/healthz`** returns only `{status}`.

## 17. Logging and Monitoring

- Structured lines `[partial-cod] <event> {json}` on stdout (PM2 out log). Events:
  - draft requests: `created`, `reused`, `superseded`, `expired`, `invalid`, `blocked-already-paid`, `limit-rejected`, `lock-timeout`;
  - payment and sync: `completed`, `completed-detected`, `advance-unverified`, `cod-balance-recorded`;
  - sweep: `sweep-expired`, `sweep-failed`;
  - failures: `invalidate-stale-failed`, `delete-stale-failed`, `delete-over-limit-draft-failed`.
- Errors: `[partial-cod] ... failed` on stderr.
- Monitor:
  - `GET /healthz` (200/503);
  - PM2 restarts (`pm2 status`);
  - the count of `advance-unverified` events and of orders tagged `partial-cod-advance-unverified`;
  - webhook delivery failures in the Dev Dashboard.

## 18. Environment Variables

| Variable | Required | Default | Notes |
|---|---|---|---|
| `SHOPIFY_API_KEY` | yes | | Client ID of the **production** app |
| `SHOPIFY_API_SECRET` | yes | | Client secret. Never commit it. |
| `SHOPIFY_APP_URL` | yes | | `https://<app-domain>`; must equal `application_url` |
| `SCOPES` | yes | | Same list as `shopify.app.toml` |
| `SHOP_CUSTOM_DOMAIN` | no | | Only for custom shop domains |
| `NODE_ENV` | set by PM2 | `production` | |
| `PORT` | no | `3000` (PM2 file) | |
| `HOST` | no | `127.0.0.1` (PM2 file) | Bind address for `react-router-serve` |
| `PARTIAL_COD_ADVANCE_PERCENTAGE` | no | `10` | Integer 1–99; invalid falls back to 10 |
| `PARTIAL_COD_MAX_ORDER_AMOUNT` | no | `49999` | Shop currency; up to 2 decimals; invalid falls back to 49999 (never "no limit") |
| `PARTIAL_COD_DELETE_STALE_DRAFTS` | no | `false` | `true` recommended in production (§8) |

The database location is fixed by `prisma/schema.prisma` (`prisma/dev.sqlite`). There is no `DATABASE_URL`.

## 19. Local Development Setup

Requirements: Node `^22.20.0 || >=24.5.0` (`package.json` engines, `engine-strict=true`), pnpm 12.23.0, Shopify CLI, and access to the development store `darveys-app.myshopify.com`.

```bash
pnpm install --frozen-lockfile
shopify app dev --store darveys-app.myshopify.com   # never select a production store
```

`shopify.web.toml` runs `prisma generate` and `prisma migrate deploy` before `react-router dev`. The CLI:
- opens a temporary Cloudflare tunnel;
- updates `application_url` and the app proxy URL for the dev preview;
- serves the theme app extension.

If the tunnel dies, `/apps/partial-cod/*` returns 500 and the cart page shows "temporarily unavailable". Restart `shopify app dev`.

On Windows, `pnpm-workspace.yaml` overrides Rollup with `@rollup/wasm-node`, because Smart App Control blocks the native binary. Stop `shopify app dev` before `prisma migrate dev`, because Windows locks the Prisma engine DLL.

Theme: Online Store › Themes › Customize › App embeds › enable **Partial COD options**. Admin: app › Payment Customization: Store Credit as required, **Cash on Delivery hidden**.

## 20. Testing Instructions

```bash
npm run test:app     # app + cart logic tests (vitest.config.js, real SQLite, fake Shopify)
npm run test         # payment customization Function unit tests
npm run lint
npm run typecheck
npm run build
```

| File | Covers |
|---|---|
| `app/partial-cod.test.js` (22) | Limit at ₹49,998 / 49,999 / 49,999.01 / 50,000; direct request over the limit; cart increased over the limit; price change after calculation; shipping excluded; guest rejection; payload validation; cheapest rate; no shipping rate; rounding; THROTTLED retry; `draftOrderCreate` timeout not retried; error mapping |
| `app/partial-cod-drafts.test.js` (26) | Reuse; supersede (tag or delete); expiry; deleted draft; paid stale draft; duplicate and late webhooks; cancelled not blocking; concurrency (5 simultaneous → 1 draft); stale lock takeover; sweep (expire, detect paid, throttle, lock held); DB failure; Shopify failure |
| `app/partial-cod-orders.test.js` (15) | Successful advance; duplicate webhook; failed or abandoned payment; unverified advance; verification tolerance; webhook retry; non-Partial-COD ignored; cancellation; refund; COD recorded once; repeat no-op; 4 simultaneous → 1 payment; unverified refused; foreign order refused |
| `app/partial-cod-cart-logic.test.js` (11) | Cart page limit boundaries; reset on increase; Full Prepaid unaffected; currency conversion; login; empty or config; display split |
| `extensions/payment-customization/tests` (42 = 35 unit + 7 wasm fixtures in `default.test.js`) | Hide COD and Store Credit; Full Prepaid methods visible; never sets payment terms |

On Windows machines where Smart App Control blocks `function-runner.exe`, the wasm fixture tests in `default.test.js` fail with `spawn UNKNOWN`. That's an environment issue, not a code failure. They passed on 18 December 2026.

**Manual end-to-end test (dev store, Bogus Gateway):**
1. Logged in, cart ≤ ₹49,999, Partial COD, then pay with card `1`. Expect the order *Partially paid* and tagged `partial-cod-advance-verified`.
2. Card `2` (decline). Expect no order, the draft still open, and the same draft reused on retry.
3. Cart > ₹49,999. Expect Partial COD disabled; increasing the cart while Partial COD is selected resets it.
4. Admin › Partial COD orders › Record COD payment. Expect *Paid* and tagged `partial-cod-balance-collected`.
5. Cancel an order. Expect the admin page to show Cancelled.

## 21. Production Deployment on Ubuntu Server using PM2

Assumes Ubuntu 24.04 LTS, a domain `app.example.com` pointing to the server, and a user `deploy`. Replace the placeholders.

**Dependencies (from the project):**

| Dependency | Version | Notes |
|---|---|---|
| Node.js | 22 LTS (≥ 22.20.0) | Required by `engines` |
| pnpm | 12.23.0 | The only lockfile is `pnpm-lock.yaml`. Do not use `npm install` or `npm ci`. The `Dockerfile` also installs with pnpm. |
| PM2 | latest | |
| nginx, certbot | | |
| `sqlite3` CLI | | For backups |
| PostgreSQL | **Not required** | |

### 21.1 Server setup

```bash
sudo apt update && sudo apt -y upgrade
sudo apt -y install curl git nginx sqlite3 ufw ca-certificates
# Node.js 22 (NodeSource)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt -y install nodejs
node -v                        # must be >= v22.20.0
sudo npm install -g pnpm@12.23.0 pm2
# Firewall
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full'
sudo ufw enable
```

### 21.2 Application setup

```bash
sudo mkdir -p /srv/shopify-app && sudo chown deploy:deploy /srv/shopify-app
cd /srv/shopify-app
git clone <your-repository-url> .
git checkout <production-branch-or-tag>
pnpm install --frozen-lockfile
```

Create `/srv/shopify-app/.env.production` (gitignored by `.env.*`; `chmod 600`):

```dotenv
SHOPIFY_API_KEY=<production client id>
SHOPIFY_API_SECRET=<production client secret>
SHOPIFY_APP_URL=https://app.example.com
SCOPES=write_products,write_metaobjects,write_metaobject_definitions,write_payment_customizations,write_draft_orders,write_orders,write_payment_terms,write_app_proxy
PARTIAL_COD_ADVANCE_PERCENTAGE=10
PARTIAL_COD_MAX_ORDER_AMOUNT=49999
PARTIAL_COD_DELETE_STALE_DRAFTS=true
```

Database, client and build. `npm run setup` = `prisma generate && prisma migrate deploy`; it creates or updates `prisma/dev.sqlite`, and only applies committed migrations, never resetting data:

```bash
chmod 600 .env.production
pnpm run setup
pnpm run build                 # react-router build → build/
```

### 21.3 PM2

`ecosystem.config.cjs` (in the repository):
- runs `node_modules/@react-router/serve/bin.js ./build/server/index.js` (the same as `npm run start`);
- uses **one fork-mode instance** (SQLite);
- binds `127.0.0.1:3000`;
- loads `.env.production`;
- restarts at 512 MB.

```bash
pm2 start ecosystem.config.cjs                 # start
pm2 status                                     # status
pm2 logs shopify-partial-cod-app --lines 200   # logs
pm2 restart shopify-partial-cod-app            # restart (brief downtime)
pm2 reload ecosystem.config.cjs --update-env   # reload after deploy / .env change
pm2 startup systemd -u deploy --hp /home/deploy   # run the printed sudo command
pm2 save                                       # persist process list for reboot
pm2 install pm2-logrotate                      # log rotation
pm2 set pm2-logrotate:max_size 20M
pm2 set pm2-logrotate:retain 14
```

### 21.4 Reverse proxy and HTTPS

`/etc/nginx/sites-available/shopify-app`:

```nginx
server {
    listen 80;
    server_name app.example.com;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }
}
```

```bash
sudo ln -s /etc/nginx/sites-available/shopify-app /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo apt -y install certbot python3-certbot-nginx
sudo certbot --nginx -d app.example.com
curl -fsS https://app.example.com/healthz      # {"status":"ok"}
```

### 21.5 Production configuration summary

| Item | Value |
|---|---|
| App URL | `https://app.example.com` (`application_url`, `SHOPIFY_APP_URL`) |
| OAuth redirect | `https://app.example.com/api/auth` (`[auth] redirect_urls`) |
| App proxy | `https://app.example.com/proxy/partial-cod`, subpath `partial-cod`, prefix `apps` |
| Webhooks | `/webhooks/app/uninstalled`, `/webhooks/app/scopes_update`, `/webhooks/draft_orders/update`, `/webhooks/orders/updated` (relative to the app URL) |
| Health check | `GET /healthz` |
| Database | `/srv/shopify-app/prisma/dev.sqlite` |
| Backups | Cron: `sqlite3 /srv/shopify-app/prisma/dev.sqlite ".backup '/var/backups/shopify-app/db-$(date +\%F).sqlite'"`, kept off-server |

**Important:** deploy new code into the **same directory**, because the SQLite file lives inside it. Never recreate the directory without restoring `prisma/dev.sqlite`.

## 22. Database Migration and Deployment

```bash
cd /srv/shopify-app
sqlite3 prisma/dev.sqlite ".backup 'prisma/backup-before-$(git rev-parse --short HEAD).sqlite'"
git fetch && git checkout <new-tag>
pnpm install --frozen-lockfile
pnpm run setup                      # prisma generate + prisma migrate deploy
pnpm run build
pm2 reload ecosystem.config.cjs --update-env
curl -fsS https://app.example.com/healthz
```

- Never run `prisma migrate dev` or `prisma migrate reset` in production.
- All Partial COD migrations are additive. The previous code version runs fine against the newer schema, which makes rollback safe (§24).
- **PostgreSQL (optional, later):**
  - change `provider` to `postgresql` with `url = env("DATABASE_URL")`;
  - create a new baseline migration, because SQLite migration SQL is not portable;
  - copy data;
  - only then run multiple PM2 instances.

## 23. Shopify App Deployment and Release Steps

The Node.js app (PM2) and the Shopify app configuration and extensions (Shopify CLI) are **separate**:
- `shopify app deploy` uploads `shopify.app.toml` settings (scopes, webhooks, app proxy, URLs) plus the extensions (`payment-customization` Function, `partial-cod-cart` theme embed) as a new **app version**;
- it does not deploy the Node server.

**Order:**
1. **Deploy the server first** (§21/§22), so the webhook, proxy and admin routes exist before Shopify starts calling them.
2. On a developer machine with the Shopify CLI, link a **separate production configuration**. Never edit the development `shopify.app.toml` for production.
   ```bash
   shopify app config link            # choose the production app → creates shopify.app.<name>.toml
   ```
   In `shopify.app.<name>.toml` set:
   - `application_url = "https://app.example.com"`;
   - `[auth] redirect_urls = ["https://app.example.com/api/auth"]`;
   - `[app_proxy] url = "https://app.example.com/proxy/partial-cod"`;
   - `automatically_update_urls_on_dev = false`;
   - the scopes and webhooks from §21.5.
3. Create a version **without releasing**, then release after approval:
   ```bash
   npm run deploy -- --config <name> --no-release     # = shopify app deploy
   shopify app release --config <name> --version <version-name>   # only with explicit approval
   ```
4. In the Dev Dashboard, approve **protected customer data** access for the production app (§10).
5. On the production store:
   - accept the updated scopes;
   - enable the **Partial COD options** app embed in the live theme;
   - in the app's Payment Customization page, set **Cash on Delivery hidden**;
   - check Settings › Notifications and payment reminders (§25).
6. Run the manual test (§20) with a real low-value order, then refund it.

## 24. Rollback Procedure

| What | How |
|---|---|
| Server code | `git checkout <previous-tag> && pnpm install --frozen-lockfile && pnpm run setup && pnpm run build && pm2 reload ecosystem.config.cjs --update-env`. Migrations are additive, so the old code works with the new columns. No down-migration is needed. |
| Database (corruption only) | `pm2 stop shopify-partial-cod-app`, copy the backup over `prisma/dev.sqlite`, `pm2 start` |
| Shopify app version | `shopify app release --config <name> --version <previous-version>`, or Dev Dashboard › Versions |
| Disable Partial COD immediately | Turn off the **Partial COD options** app embed in the theme editor. Full Prepaid keeps working, and existing orders and webhooks continue. |
| Open drafts | Unpaid drafts expire and are retired by the sweep. Paid orders are untouched. |

## 25. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| "Partial COD is temporarily unavailable" | `/apps/partial-cod/config` failed. Check `pm2 status`, `/healthz` and the app proxy URL. In development, the CLI tunnel died: restart `shopify app dev`. |
| "Log in to use Partial COD" | Expected for guests |
| "available only for orders up to ₹49,999" | Eligible amount over `PARTIAL_COD_MAX_ORDER_AMOUNT` (§6) |
| "We couldn't calculate shipping to your default address" | The customer has no default address, or no shipping zone covers it |
| 409 "already being prepared" | Another request for the same customer holds the lock; retry |
| 409 `alreadyPaid` | This exact cart was already paid in the last 24 h |
| 503 `retry` | Shopify throttled or timed out; retry |
| "Access denied … CalculatedDraftOrder" | Protected customer data not approved for the app |
| "The user must have access to set payment terms" | `write_payment_terms` scope not granted |
| Order tagged `partial-cod-advance-unverified` | Advance not received (pending or too small). Don't ship; check the order's transactions. |
| Record COD refused | Order cancelled or advance not verified |
| Customer received a payment request or reminder for the balance | "Due on fulfillment" terms let Shopify send payment requests or reminders. Review Settings › Payments › Payment reminders and the notification templates for the COD process. |
| Webhook not arriving | Dev Dashboard › Webhooks delivery logs. Routes must be reachable at the app URL. |

## 26. Production Readiness Checklist

- [ ] Business confirms the limit rule (§6: merchandise after discounts, GST included, shipping excluded).
- [ ] Manual end-to-end tests in §20 pass on the development store, in particular **declined payment** and **the deferred/"pay later" option on the invoice checkout must not allow completing without the advance**.
- [ ] Production app configuration created with `shopify app config link`; URLs, proxy, webhooks and scopes correct.
- [ ] Protected customer data approved for the production app.
- [ ] Server: Node ≥ 22.20, pnpm 12.23.0, `.env.production` (600), HTTPS, `/healthz` 200, PM2 startup saved, log rotation on, daily DB backup off-server.
- [ ] `PARTIAL_COD_DELETE_STALE_DRAFTS=true`.
- [ ] `pnpm run setup` applied all three migrations; `prisma migrate status` is clean.
- [ ] App version created with `--no-release`; released only after explicit approval.
- [ ] Theme embed enabled; native COD hidden by the payment customization; Store Credit setting as desired.
- [ ] Payment reminders and notification templates reviewed for COD.
- [ ] Staff instructed: ship only `partial-cod-advance-verified`; record COD in Admin › Partial COD orders after remittance.
- [ ] A low-value production test order placed, verified, then refunded.
- [ ] (App Store distribution only) mandatory compliance webhooks configured. Not part of this template's config.
