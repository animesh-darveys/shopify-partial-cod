import { useEffect, useRef, useState } from "react";
import { useFetcher, useLoaderData, useNavigate, useParams, useRouteError } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import {
  PaymentCustomizationError,
  createCustomization,
  deleteCustomization,
  findExistingCustomization,
  getCustomization,
  getFunction,
  updateCustomization,
} from "../payment-customization.server";
import {
  DEFAULT_CONFIGURATION,
  FUNCTION_HANDLE,
  configurationFromForm,
  detailsPath,
  readConfiguration,
  toCustomizationGid,
  toNumericId,
} from "../payment-customization.shared";

const errorMessages = (error) => {
  if (error instanceof PaymentCustomizationError) return error.messages;
  throw error; // Unexpected errors (incl. auth Responses) go to the boundary.
};

export const loader = async ({ request, params }) => {
  const { admin, redirect } = await authenticate.admin(request);

  if (params.functionHandle !== FUNCTION_HANDLE) {
    throw new Response("Unknown payment customization function", { status: 404 });
  }

  try {
    const shopifyFunction = await getFunction(admin);

    if (params.id === "new") {
      // Only one customization per store: send merchants to the existing one.
      const existing = await findExistingCustomization(admin, shopifyFunction);
      if (existing) return redirect(detailsPath(toNumericId(existing.id)));

      return {
        customization: null,
        configuration: { ...DEFAULT_CONFIGURATION },
        functionAvailable: Boolean(shopifyFunction),
        notFound: false,
        errors: [],
      };
    }

    const customization = await getCustomization(admin, toCustomizationGid(params.id));
    return {
      customization,
      configuration: readConfiguration(customization),
      functionAvailable: Boolean(shopifyFunction),
      notFound: !customization,
      errors: [],
    };
  } catch (error) {
    return {
      customization: null,
      configuration: { ...DEFAULT_CONFIGURATION },
      functionAvailable: true,
      notFound: false,
      errors: errorMessages(error),
    };
  }
};

export const action = async ({ request, params }) => {
  const { admin } = await authenticate.admin(request);

  if (params.functionHandle !== FUNCTION_HANDLE) {
    return { ok: false, errors: ["Unknown payment customization function."] };
  }

  const formData = await request.formData();
  const intent = formData.get("intent");

  try {
    if (intent === "delete") {
      if (params.id === "new") return { ok: false, errors: ["Nothing to remove."] };
      await deleteCustomization(admin, toCustomizationGid(params.id));
      return { ok: true, intent, message: "Payment customization removed" };
    }

    const configuration = configurationFromForm(formData);
    let customization;

    if (params.id === "new") {
      const shopifyFunction = await getFunction(admin);
      if (!shopifyFunction) {
        return {
          ok: false,
          errors: [
            "The payment customization function is not available on this store yet. Run `shopify app dev` (or deploy the app) and try again.",
          ],
        };
      }
      // Guard against duplicates (e.g. double submit, or a second browser tab).
      const existing = await findExistingCustomization(admin, shopifyFunction);
      customization = existing
        ? await updateCustomization(admin, existing.id, configuration)
        : await createCustomization(admin, configuration);
    } else {
      customization = await updateCustomization(admin, toCustomizationGid(params.id), configuration);
    }

    return {
      ok: true,
      intent: "save",
      message: "Payment customization saved",
      id: toNumericId(customization.id),
      customization,
    };
  } catch (error) {
    return { ok: false, errors: errorMessages(error) };
  }
};

function statusText(customization, configuration) {
  if (!customization) return "Save to create the payment customization on this store.";
  const hidden = [
    configuration.hideStoreCredit && "Store Credit",
    configuration.hideCod && "Cash on Delivery",
  ].filter(Boolean);
  if (!customization.enabled || hidden.length === 0) {
    return "No payment methods are hidden at checkout.";
  }
  return `Hidden at checkout: ${hidden.join(" and ")}.`;
}

function statusBadge(customization) {
  if (!customization) return <s-badge>Not created</s-badge>;
  return customization.enabled ? (
    <s-badge tone="success">Active</s-badge>
  ) : (
    <s-badge tone="neutral">Inactive</s-badge>
  );
}

export default function PaymentCustomizationPage() {
  const loaderData = useLoaderData();
  const fetcher = useFetcher();
  const shopify = useAppBridge();
  const navigate = useNavigate();
  const params = useParams();

  const { hideStoreCredit: loadedHideStoreCredit, hideCod: loadedHideCod } =
    loaderData.configuration;
  const [configuration, setConfiguration] = useState(loaderData.configuration);

  useEffect(() => {
    setConfiguration({ hideStoreCredit: loadedHideStoreCredit, hideCod: loadedHideCod });
  }, [loadedHideStoreCredit, loadedHideCod]);

  const setSetting = (key) => (event) => {
    const { checked } = event.currentTarget;
    setConfiguration((current) => ({ ...current, [key]: checked }));
  };

  const customization =
    fetcher.data?.ok && fetcher.data.customization
      ? fetcher.data.customization
      : loaderData.customization;

  const isSaving = fetcher.state !== "idle" && fetcher.formData?.get("intent") === "save";
  const isDeleting = fetcher.state !== "idle" && fetcher.formData?.get("intent") === "delete";
  const savedConfiguration = customization ? readConfiguration(customization) : null;
  const isDirty =
    !savedConfiguration ||
    configuration.hideStoreCredit !== savedConfiguration.hideStoreCredit ||
    configuration.hideCod !== savedConfiguration.hideCod;
  const inputsDisabled =
    !loaderData.functionAvailable || loaderData.notFound || isSaving || isDeleting;

  const handledResult = useRef(null);
  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return;
    // Handle each action result once (params.id changes after navigating).
    if (handledResult.current === fetcher.data) return;
    handledResult.current = fetcher.data;
    if (fetcher.data.ok) {
      shopify.toast.show(fetcher.data.message);
      if (fetcher.data.intent === "delete") {
        navigate(detailsPath("new"));
      } else if (params.id === "new" && fetcher.data.id) {
        navigate(detailsPath(fetcher.data.id), { replace: true });
      }
    } else {
      shopify.toast.show("Could not save payment customization", { isError: true });
    }
  }, [fetcher.state, fetcher.data, shopify, navigate, params.id]);

  const save = () =>
    fetcher.submit(
      {
        intent: "save",
        hideStoreCredit: String(configuration.hideStoreCredit),
        hideCod: String(configuration.hideCod),
      },
      { method: "POST" },
    );
  const remove = () => fetcher.submit({ intent: "delete" }, { method: "POST" });

  const errors = [...loaderData.errors, ...(fetcher.data?.ok === false ? fetcher.data.errors : [])];

  return (
    <s-page heading="Payment Customization">
      <s-button
        slot="primary-action"
        variant="primary"
        onClick={save}
        disabled={!loaderData.functionAvailable || loaderData.notFound || !isDirty || isDeleting}
        {...(isSaving ? { loading: true } : {})}
      >
        Save
      </s-button>

      <s-stack direction="block" gap="base">
        <s-paragraph>Manage payment methods displayed during checkout.</s-paragraph>

        {errors.length > 0 && (
          <s-banner tone="critical" heading="Something went wrong">
            {errors.map((message) => (
              <s-paragraph key={message}>{message}</s-paragraph>
            ))}
          </s-banner>
        )}

        {!loaderData.functionAvailable && (
          <s-banner tone="warning" heading="Function not available">
            <s-paragraph>
              The payment customization function isn&apos;t available on this store yet. Run{" "}
              <code>shopify app dev</code> or deploy the app, then reload this page.
            </s-paragraph>
          </s-banner>
        )}

        {loaderData.notFound && (
          <s-banner tone="warning" heading="Customization not found">
            <s-paragraph>
              This payment customization doesn&apos;t exist or belongs to another function.{" "}
              <s-link href={detailsPath("new")}>Create a new one</s-link>.
            </s-paragraph>
          </s-banner>
        )}
      </s-stack>

      <s-section heading="Store Credit Visibility">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            Control whether customers can apply their Shopify Store Credit balance during
            checkout.
          </s-paragraph>

          <s-checkbox
            label="Hide Store Credit"
            details="Hides the “Apply store credit” option at checkout. Shopify shows Store Credit and Shop Cash as one payment method, so both are hidden together. Gift cards, credit cards and other payment methods are not affected."
            checked={configuration.hideStoreCredit}
            disabled={inputsDisabled}
            onChange={setSetting("hideStoreCredit")}
          />
        </s-stack>
      </s-section>

      <s-section heading="Cash on Delivery Visibility">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            Control whether customers can choose Cash on Delivery (COD) during checkout.
          </s-paragraph>

          <s-checkbox
            label="Hide Cash on Delivery"
            details="Hides any payment method whose name contains “Cash on Delivery” or the word “COD”, such as Shopify’s default “Cash on Delivery (COD)”. If you renamed your COD method to something else, it won’t be matched."
            checked={configuration.hideCod}
            disabled={inputsDisabled}
            onChange={setSetting("hideCod")}
          />
        </s-stack>
      </s-section>

      <s-section slot="aside" heading="Status">
        <s-stack direction="block" gap="base">
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-text>Customization:</s-text>
            {statusBadge(customization)}
          </s-stack>
          <s-paragraph>
            {statusText(customization, savedConfiguration)}
          </s-paragraph>
          {customization && (
            <s-button
              tone="critical"
              variant="secondary"
              onClick={remove}
              disabled={isSaving}
              {...(isDeleting ? { loading: true } : {})}
            >
              Remove customization
            </s-button>
          )}
        </s-stack>
      </s-section>
    </s-page>
  );
}

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
