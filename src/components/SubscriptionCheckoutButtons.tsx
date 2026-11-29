"use client";

import { useState, type ChangeEvent } from "react";
import { PLAN_CATALOG, formatPaiseAsRupees, type CurrentPaidPlanId } from "../lib/billing/catalog.ts";
import { TRIAL_DISCLOSURE } from "../lib/billing/subscription-state.ts";

export function SubscriptionCheckoutButtons({ planId, subscriptionEnabled, manualEnabled }: { planId: CurrentPaidPlanId; subscriptionEnabled: boolean; manualEnabled: boolean }) {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [autoRenewConsent, setAutoRenewConsent] = useState(false);
  const start = async (mode: "subscription" | "manual") => {
    if (busy || (mode === "subscription" ? !subscriptionEnabled || !autoRenewConsent : !manualEnabled)) return;
    setBusy(true); setMessage("Opening secure checkout…");
    try {
      const response = await fetch(mode === "subscription" ? "/api/payments/razorpay/subscriptions" : "/api/payments/razorpay/manual", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ planId, interval: "weekly", ...(mode === "subscription" ? { autoRenewConsent } : {}) }) });
      const data = await response.json() as { checkoutUrl?: unknown; error?: string };
      if (!response.ok) throw new Error(data.error === "checkout_requires_review" ? "This checkout needs support review. Do not retry until its status is confirmed." : "checkout_unavailable");
      if (typeof data.checkoutUrl !== "string") throw new Error("checkout_unavailable");
      window.location.assign(data.checkoutUrl);
    } catch (cause) { setMessage(cause instanceof Error ? cause.message : "Checkout could not start. Sign in and try again."); setBusy(false); }
  };

  return <div className="checkout-actions" data-billing-interval="weekly">
    <fieldset><legend>7-day free trial, then weekly renewal</legend>
      <p>{TRIAL_DISCLOSURE}</p>
      <p>Returning subscribers who are not eligible for the one-time trial are charged at the weekly price when their subscription starts.</p>
      <label><input type="checkbox" checked={autoRenewConsent} onChange={(event: ChangeEvent<HTMLInputElement>) => setAutoRenewConsent(event.currentTarget.checked)} /> I agree to weekly automatic renewal at the displayed amount until I cancel.</label>
      <button type="button" disabled={!subscriptionEnabled || busy || !autoRenewConsent} onClick={() => void start("subscription")}>Start weekly subscription</button>
      {!subscriptionEnabled && <small>Subscription checkout is unavailable until weekly sandbox configuration is complete.</small>}
    </fieldset>
    <fieldset><legend>One-time weekly access</legend>
      <p>Pay once for seven days of access. No automatic renewal. Access starts only after payment is verified.</p>
      <button type="button" disabled={!manualEnabled || busy} onClick={() => void start("manual")}>Pay {formatPaiseAsRupees(PLAN_CATALOG[planId].pricePaise.weekly)} once for 7 days</button>
      {!manualEnabled && <small>One-time checkout is unavailable until billing configuration is complete.</small>}
    </fieldset>
    {message && <p role="status">{message}</p>}
    <small>Paid entitlements update only after server-verified payment records or signed subscription events. A checkout redirect is not proof of payment.</small>
  </div>;
}
