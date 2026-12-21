# Payment Customization: Hide Store Credit and Cash on Delivery

Hides Shopify **Store Credit** ("Apply store credit") and/or **Cash on Delivery (COD)** from the
checkout payment section using a Shopify Function (`cart.payment-methods.transform.run`). Each is a
separate merchant setting. All other payment methods (credit card, gift cards, wallets, bank
deposit, etc.) are left untouched.

| Item | Value |
| --- | --- |
| Function extension | `extensions/payment-customization` (handle `payment-customization`) |
| Function API version | `2026-07` (`shopify.extension.toml`) |
| Admin API version | `2026-07` (`ApiVersion.July26` in `app/shopify.server.js`) |
| Required scope | `write_payment_customizations` |
| Admin UI | `/app/payment-customization` → `/app/payment-customization/payment-customization/:id` |

## 1. Platform behavior and limitations (verified against shopify.dev)

- Store Credit is exposed in the Function input `paymentMethods` as a single entry whose `name` is
  **`Redeemable payment method`**. This is a *display string*, not a stable identifier; Shopify
  notes it can change. The Function matches it exactly (trimmed, case-insensitive) and never
  uses partial matching, so it cannot hide anything else by accident.
- **Store Credit and Shop Cash share that one entry. Hiding it hides both.** They cannot be hidden
  independently.
- **Cash on Delivery** is a manual payment method whose name the merchant controls (Shopify's
  default is `Cash on Delivery (COD)`). The Function hides any method whose name contains
  "cash on delivery" or the whole word "COD" (case-insensitive). A COD method renamed to something
  else (for example "Pay at door") will **not** be matched. COD offered by a third-party payment
  app appears under that app's name; it's matched only if the name fits the rule above.
- **Gift cards are a separate entry** and are not affected.
- The entry appears when the shop offers store credit to a signed-in customer (or accepts Shop
  Cash), regardless of balance. The input does not include the balance.
- Plan and geographic restrictions apply: operations on restricted methods may not take effect.
- Inside **Shop Pay**, payment customization Functions don't apply operations except to the native
  gift card field.
- A store can have at most **25 active** payment customizations.

## 2. Architecture

```
Shopify admin (embedded app)                         Checkout
┌──────────────────────────────────────┐            ┌──────────────────────────────┐
│ /app/payment-customization           │            │ cart.payment-methods.        │
│   └─ redirect to existing or /new    │            │   transform.run (Wasm)       │
│ /app/payment-customization/          │  Admin     │  input: paymentMethods,      │
│   payment-customization/:id          │  GraphQL   │   paymentCustomization.      │
│   (loader/action → .server module)   ├──────────► │   metafield (config)         │
│                                      │ Payment    │  output: paymentMethodHide   │
│                                      │ Customiz.  │   for "Redeemable payment    │
│                                      │ + metafield│   method" only               │
└──────────────────────────────────────┘            └──────────────────────────────┘
```

No database tables are used. The configuration lives in a `json` metafield on the
PaymentCustomization object (`$app:payment-customization` / `function-configuration`), so Prisma
is not involved.

### Files

| File | Purpose |
| --- | --- |
| `extensions/payment-customization/shopify.extension.toml` | Function target and UI paths (`create`/`details`) |
| `extensions/payment-customization/src/cart_payment_methods_transform_run.graphql` | Function input query |
| `extensions/payment-customization/src/cart_payment_methods_transform_run.js` | Function logic |
| `extensions/payment-customization/tests/cart_payment_methods_transform_run.test.js` | Unit tests |
| `extensions/payment-customization/tests/fixtures/*.json` | Wasm integration fixtures (run by `tests/default.test.js`) |
| `app/payment-customization.server.js` | Admin GraphQL operations and error mapping (server-only) |
| `app/payment-customization.shared.js` | Constants and pure helpers shared with the UI |
| `app/routes/app.payment-customization._index.jsx` | Nav entry: redirects to the existing customization or `new` |
| `app/routes/app.payment-customization.$functionHandle.$id.jsx` | Create / view / update / remove page |

## 3. Function execution flow

1. Shopify runs the Function at checkout for every **enabled** payment customization that uses it.
2. Input query:

   ```graphql
   query CartPaymentMethodsTransformRunInput {
     paymentMethods { id name }
     paymentCustomization {
       metafield(namespace: "$app:payment-customization", key: "function-configuration") { value }
     }
   }
   ```
3. The metafield value is parsed as `{ "hideStoreCredit": boolean, "hideCod": boolean }`. Each key
   falls back independently when missing, invalid or wrongly typed: `hideStoreCredit` → `true`,
   `hideCod` → `false` (COD is never hidden by accident). The Function never throws.
4. If both settings are `false`, the Function returns `{ operations: [] }`.
5. Otherwise it emits one `paymentMethodHide` per matching method: `Redeemable payment method`
   (when `hideStoreCredit`) and COD-named methods (when `hideCod`):

   ```json
   { "operations": [{ "paymentMethodHide": { "paymentMethodId": "<id>" } }] }
   ```
   `placements` is omitted, so all placements are hidden.
6. If nothing matches (or the list is empty), it returns `{ operations: [] }`.

## 4. Payment Customization lifecycle (Admin GraphQL)

All operations were validated against the Admin API `2026-07` schema. In this version
`PaymentCustomizationInput` accepts **`functionHandle`**; `functionId` is no longer an input.

| Operation | Use |
| --- | --- |
| `shopifyFunctions(apiType: "payment_customization")` | Confirms this app's function (handle `payment-customization`) is deployed on the store ("missing function" handling) |
| `paymentCustomizations(first, after)` | Finds an existing customization whose `shopifyFunction.id` is ours (duplicate prevention; paginated) |
| `paymentCustomization(id)` | Loads the details page; rejects customizations from other functions |
| `paymentCustomizationCreate(paymentCustomization: {functionHandle, title, enabled, metafields})` | First save |
| `paymentCustomizationUpdate(id, paymentCustomization: {title, enabled, metafields})` | Later saves |
| `paymentCustomizationDelete(id)` | "Remove customization" button (also used for rollback) |

- **Save** writes metafield `{"hideStoreCredit":…,"hideCod":…}` and sets
  `enabled: hideStoreCredit || hideCod`. The customization title is "Hide Store Credit / COD".
- **Both settings off**: `enabled: false`. The customization stops running, which frees an
  active-customization slot. The metafield is a second safeguard.
- Only *our* customization is ever updated or deleted. Other apps' or other functions'
  customizations are never touched. `paymentCustomizationActivation` is deliberately not used.
- **No duplicates**: both the `new` loader and the create action look up an existing
  customization first. The loader redirects to it, and the action updates it instead of creating
  a second one.
- **Errors**: `userErrors` codes are mapped to readable messages (for example
  `MAXIMUM_ACTIVE_PAYMENT_CUSTOMIZATIONS` and `FUNCTION_NOT_FOUND`). "Access denied" errors are
  reported as a missing `write_payment_customizations` permission. Unauthenticated requests are
  handled by `authenticate.admin` (redirect or re-auth).

## 5. Configuration UI

Built with Polaris web components (`s-page`, `s-section`, `s-checkbox`, `s-badge`, `s-banner`,
`s-button`), matching the template's conventions, plus App Bridge toasts.

- Page **Payment Customization**: "Manage payment methods displayed during checkout."
- Card **Store Credit Visibility**, with the **Hide Store Credit** checkbox.
- Card **Cash on Delivery Visibility**, with the **Hide Cash on Delivery** checkbox.
- Both are pre-checked when creating a new customization. An existing customization saved before
  the COD setting existed shows COD unchecked, matching what checkout does.
- **Save** primary action, with a loading state. It is disabled while there are no changes.
- **Status** aside: *Not created* / *Active* / *Inactive* badge, and a **Remove customization** button.
- Success and error toasts; banners for errors, a function that isn't deployed, and a
  customization that isn't found.
- Merchants can also reach the page from **Settings → Payments → Customizations** in Shopify
  admin. This uses the `[extensions.ui.paths]` `create`/`details` values in `shopify.extension.toml`.

## 6. Permissions

`shopify.app.toml` scopes now include `write_payment_customizations`. All existing scopes are
kept. After the scope change:

- **Dev**: `shopify app dev` pushes the new config to the dev app. Open the app in the dev store's
  admin; Shopify prompts the merchant to approve the new scope.
- **Production (later)**: after `shopify app deploy` and release, existing installs must reopen the
  app and approve the updated scopes before the payment customization page works. Until then the
  page shows the missing-permission message.

> **Store eligibility:** Functions from **custom apps** only run on Shopify Plus or development
> stores. Public (App Store) apps can run on all plans.

## 7. Local testing

```bash
pnpm install --frozen-lockfile
npm test                                   # function unit + wasm fixture tests (vitest run)
npm run typecheck
npm run lint
npm run build
cd extensions/payment-customization && npm exec -- shopify app function build
# Run one fixture through the wasm
npm exec -- shopify app function run --input <input.json> --export cart-payment-methods-transform-run
```

> **Windows Smart App Control / App Control for Business** can block native binaries
> (`@rollup/rollup-win32-x64-msvc/*.node`, `function-runner-*.exe`). When this happens, `vite`,
> `vitest`, `react-router build` and `shopify app function run` fail with `ERR_DLOPEN_FAILED` /
> `spawn UNKNOWN`. This is a machine policy issue, not a project issue. Run on a machine without
> that policy, or allow the binaries.

## 8. Development store setup

1. Use a **separate development store**. Do not select a production store.
2. `shopify app dev`. When prompted, pick **this** app (`test-app`, client_id `0ef81ac8…`) and the
   dev store. Never link this project to the Darveys Discounts production app.
3. Approve the `write_payment_customizations` scope when the app opens.
4. In the dev store admin: **Settings → Payments**. Enable a test gateway and, if needed, Cash on
   Delivery.
5. Enable store credit for customers and issue store credit to a test customer (**Customers →
   customer → Store credit**).
6. In the app: **Payment Customization**. Check **Hide Store Credit** and **Hide Cash on
   Delivery**, then click **Save**. The status becomes *Active*.
7. Log in as that customer on the storefront and go to checkout. "Apply store credit" and COD are
   hidden; card and gift card remain.
8. Uncheck **Hide Cash on Delivery** and save: COD reappears, store credit stays hidden.
9. Uncheck both and save (status *Inactive*): everything reappears.
10. Function runs can be inspected in the Partner Dashboard / `shopify app dev` logs
   (**Extensions → payment-customization → Runs**).

## 9. Production deployment (requires explicit approval)

Not performed as part of this implementation.

1. Make sure `shopify.app.toml` belongs to the intended production app (`shopify app config use`).
   It must **not** be the Darveys Discounts app.
2. `shopify app deploy` creates a new app version (includes the function and the scope change).
3. Review the version in the Partner Dashboard, then release it **only after approval**.
4. Merchants approve the new scope, then open **Payment Customization** and click **Save**.

## 10. Rollback

Fastest, per store, with no deploy:
- In the app, uncheck the setting to restore and save; uncheck both to disable the customization, **or** click
  **Remove customization** (`paymentCustomizationDelete`), **or** delete or deactivate it in Shopify
  admin under **Settings → Payments → Customizations**.

App-wide:
- In the Partner Dashboard, release the previous app version, or deploy a version without the
  function. Customizations that reference a removed function stop running.
- Code: revert the files listed in section 2 and the scope line in `shopify.app.toml`.
