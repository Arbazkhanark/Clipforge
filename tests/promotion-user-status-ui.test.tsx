import test from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { SubscriptionCheckoutButtons } from "../src/components/SubscriptionCheckoutButtons.tsx";

const html = (node: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(node);
test("subscription checkout offers weekly trial and one-time options without new coupon entry", () => {
  const output = html(<SubscriptionCheckoutButtons planId="creator" subscriptionEnabled={true} manualEnabled={true} />);
  assert.match(output, /7-day free trial, then weekly renewal/);
  assert.match(output, /I agree to weekly automatic renewal/);
  assert.match(output, /Start weekly subscription/);
  assert.match(output, /Pay ₹499 once for 7 days/);
  assert.doesNotMatch(output, /coupon|redeem|monthly|agency/i);
});
