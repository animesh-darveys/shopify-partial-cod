/* Partial COD – cart page payment options (theme app embed).
 *
 * Two options: Full Prepaid (the theme's normal checkout, unchanged) and
 * Partial COD (pay the advance online in a Shopify draft order invoice
 * checkout, balance in cash at delivery). There is no Full COD option.
 *
 * Partial COD is offered only to logged-in customers whose cart total is
 * within the COD limit. The selection is kept per browser tab
 * (sessionStorage) and re-validated on every cart change and again on click.
 * The server validates everything again; this script never sends amounts.
 */
(() => {
  const configEl = document.getElementById("partial-cod-config");
  const Logic = window.PartialCodLogic;
  if (!configEl || !Logic) return;
  const config = JSON.parse(configEl.textContent);

  const PANEL_ID = "partial-cod-options";
  const STORAGE_KEY = "partialCodChoice";
  const CHECKOUT_SELECTOR = '#checkout, button[name="checkout"], input[name="checkout"]';

  const readStoredChoice = () => {
    try {
      return sessionStorage.getItem(STORAGE_KEY) === "partial" ? "partial" : "prepaid";
    } catch {
      return "prepaid";
    }
  };
  const storeChoice = (choice) => {
    try {
      sessionStorage.setItem(STORAGE_KEY, choice);
    } catch {
      // Storage unavailable (private mode): the choice lasts for this page only.
    }
  };

  const state = {
    choice: readStoredChoice(),
    percentage: null,
    maxOrderAmount: null,
    configError: "",
    cart: null,
    evaluation: { available: false, reason: "empty", eligibleAmount: null },
    busy: false,
    error: "",
    notice: "",
  };

  // ---------- money ----------
  const withDelimiters = (value, digits, thousands, decimal) => {
    const [int, frac] = value.toFixed(digits).split(".");
    const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, thousands);
    return frac ? `${grouped}${decimal}${frac}` : grouped;
  };

  const formatMoney = (units, currency) => {
    if (currency === config.shopCurrency && config.moneyFormat) {
      return config.moneyFormat.replace(/\{\{\s*(\w+)\s*\}\}/, (_, key) => {
        switch (key) {
          case "amount_no_decimals":
            return withDelimiters(units, 0, ",", ".");
          case "amount_with_comma_separator":
            return withDelimiters(units, 2, ".", ",");
          case "amount_no_decimals_with_comma_separator":
            return withDelimiters(units, 0, ".", ",");
          default:
            return withDelimiters(units, 2, ",", ".");
        }
      });
    }
    try {
      return new Intl.NumberFormat(document.documentElement.lang || undefined, {
        style: "currency",
        currency,
      }).format(units);
    } catch {
      return `${units.toFixed(2)} ${currency}`;
    }
  };

  // ---------- data ----------
  const getCart = async () => {
    const res = await fetch("/cart.js", { headers: { Accept: "application/json" }, cache: "no-store" });
    if (!res.ok) throw new Error("Could not load cart");
    return res.json();
  };

  const getConfig = async () => {
    const res = await fetch(`${config.proxyBase}/config`, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`GET ${config.proxyBase}/config returned ${res.status}`);
    return res.json();
  };

  const currencyRate = () => window.Shopify?.currency?.rate;

  const evaluate = (cart) =>
    Logic.evaluate({
      cart,
      percentage: state.percentage,
      maxOrderAmount: state.maxOrderAmount,
      loggedIn: Boolean(config.loggedIn),
      shopCurrency: config.shopCurrency,
      rate: currencyRate(),
    });

  const limitText = () => formatMoney(Number(state.maxOrderAmount), config.shopCurrency);

  // ---------- rendering ----------
  const escape = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  const optionHtml = (value, title, description, extra = "", disabled = false) => `
    <label class="pcod-option${state.choice === value ? " is-selected" : ""}${disabled ? " is-disabled" : ""}">
      <input type="radio" name="pcod-choice" value="${value}" ${state.choice === value ? "checked" : ""} ${state.busy || disabled ? "disabled" : ""}>
      <span class="pcod-option__body">
        <span class="pcod-option__title">${title}</span>
        <span class="pcod-option__desc">${description}</span>
        ${extra}
      </span>
    </label>`;

  const unavailableNote = (reason) => {
    switch (reason) {
      case "over_limit":
        return `Partial COD is available only for orders up to ${escape(limitText())}. Please pay the full amount online.`;
      case "login":
        return `<a href="${escape(config.loginUrl || "/account/login")}">Log in</a> to use Partial COD.`;
      case "config":
        return escape(state.configError || "Loading…");
      default:
        return "";
    }
  };

  const render = (panel) => {
    const { cart, percentage, evaluation } = state;
    const hasItems = Boolean(cart && cart.item_count > 0);
    const pct = percentage || 10;
    let partialExtra = "";
    const partialDesc = `Pay ${pct}% now and the rest in cash at delivery.`;

    if (evaluation.available) {
      const { advance, remaining } = Logic.split(cart, percentage);
      partialExtra = `
        <span class="pcod-split">
          <span>Pay now: <strong>${escape(formatMoney(advance, cart.currency))}</strong></span>
          <span>Pay on delivery: <strong>${escape(formatMoney(remaining, cart.currency))}</strong></span>
        </span>
        <span class="pcod-note">Based on the cart total. Shipping, if any, is added to the amount paid on delivery. Final amounts are shown at checkout.</span>`;
    } else if (hasItems) {
      partialExtra = `<span class="pcod-note">${unavailableNote(evaluation.reason)}</span>`;
    }

    const partialTitle = `Partial COD – Pay ${pct}% Advance`;

    panel.innerHTML = `
      <fieldset class="pcod-fieldset">
        <legend class="pcod-legend">Payment option</legend>
        ${optionHtml("prepaid", "Full Prepaid", "Pay the full amount online.")}
        ${hasItems ? optionHtml("partial", partialTitle, partialDesc, partialExtra, !evaluation.available) : ""}
      </fieldset>
      ${state.busy ? '<p class="pcod-status">Preparing your secure checkout…</p>' : ""}
      ${state.notice ? `<p class="pcod-error" role="status">${escape(state.notice)}</p>` : ""}
      ${state.error ? `<p class="pcod-error" role="alert">${escape(state.error)}</p>` : ""}`;

    panel.querySelectorAll('input[name="pcod-choice"]').forEach((input) => {
      input.addEventListener("change", () => {
        state.choice = input.value === "partial" ? "partial" : "prepaid";
        state.error = "";
        state.notice = "";
        storeChoice(state.choice);
        render(panel);
      });
    });
  };

  const ensurePanel = () => {
    const button = document.querySelector(CHECKOUT_SELECTOR);
    if (!button) return null;
    let panel = document.getElementById(PANEL_ID);
    if (!panel) {
      panel = document.createElement("div");
      panel.id = PANEL_ID;
      panel.className = "pcod";
      const anchor = button.closest(".cart__ctas") || button;
      anchor.parentNode.insertBefore(panel, anchor);
      render(panel);
    }
    return panel;
  };

  /** Applies a fresh cart: re-evaluates eligibility and resets an invalid selection. */
  const applyCart = (cart) => {
    state.cart = cart;
    state.evaluation = evaluate(cart);
    const next = Logic.nextChoice(state.choice, state.evaluation);
    if (next !== state.choice) {
      state.choice = next;
      storeChoice(next);
      if (state.evaluation.reason === "over_limit") {
        state.notice = `Your order is above ${limitText()}, so Partial COD isn't available. Full Prepaid is selected.`;
      }
    }
  };

  const refresh = async () => {
    try {
      applyCart(await getCart());
    } catch {
      applyCart(null);
    }
    const panel = ensurePanel();
    if (panel) render(panel);
  };

  // ---------- Partial COD checkout ----------
  const startPartialCod = async () => {
    const panel = ensurePanel();
    state.busy = true;
    state.error = "";
    state.notice = "";
    if (panel) render(panel);

    try {
      // Re-validate on the latest cart (it may have changed in another tab).
      const cart = await getCart();
      applyCart(cart);
      if (state.choice !== "partial") {
        state.busy = false;
        if (panel) render(panel);
        return; // reset to Full Prepaid with a notice; the customer clicks again
      }

      const res = await fetch(`${config.proxyBase}/draft-order`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          cartToken: cart.token,
          currency: cart.currency,
          items: cart.items.map((item) => ({ variantId: item.variant_id, quantity: item.quantity })),
          discountCodes: (cart.discount_codes || []).filter((d) => d.applicable).map((d) => d.code),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.invoiceUrl) {
        if (data.code === "over_limit") {
          state.choice = "prepaid";
          storeChoice("prepaid");
        }
        throw new Error(data.error || "We couldn't start Partial COD checkout. Please try again.");
      }
      window.location.assign(data.invoiceUrl);
    } catch (error) {
      state.busy = false;
      state.error = error.message;
      if (panel) render(panel);
    }
  };

  // Intercept the theme's checkout button only when Partial COD is selected;
  // Full Prepaid keeps the theme's normal checkout untouched.
  document.addEventListener(
    "click",
    (event) => {
      const button = event.target.closest && event.target.closest(CHECKOUT_SELECTOR);
      if (!button || state.choice !== "partial") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!state.busy) startPartialCod();
    },
    true,
  );
  document.addEventListener(
    "submit",
    (event) => {
      if (state.choice !== "partial") return;
      const submitter = event.submitter;
      if (submitter && submitter.matches(CHECKOUT_SELECTOR)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!state.busy) startPartialCod();
      }
    },
    true,
  );

  // Re-evaluate whenever the theme changes the cart (quantity, discount, remove).
  // Throttled: at most one /cart.js request per 400 ms, whatever the theme does.
  let scheduled = null;
  const scheduleRefresh = (delay) => {
    if (scheduled) return;
    scheduled = setTimeout(() => {
      scheduled = null;
      refresh();
    }, delay);
  };
  new MutationObserver((mutations) => {
    const panel = document.getElementById(PANEL_ID);
    if (!panel || mutations.some((m) => !panel.contains(m.target))) scheduleRefresh(400);
  }).observe(document.querySelector("main") || document.body, { childList: true, subtree: true });
  document.addEventListener("cart:update", () => scheduleRefresh(300));

  // Back/forward cache restores the page as it was ("Preparing…"): reset it.
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    state.busy = false;
    state.error = "";
    refresh();
  });

  (async () => {
    try {
      const remote = await getConfig();
      state.percentage = remote.advancePercentage;
      state.maxOrderAmount = remote.maxOrderAmount;
    } catch (error) {
      // Partial COD is shown as unavailable; Full Prepaid keeps working.
      state.percentage = null;
      state.maxOrderAmount = null;
      state.configError = "Partial COD is temporarily unavailable.";
      console.warn("[partial-cod] config request failed:", error.message);
    }
    await refresh();
  })();
})();
