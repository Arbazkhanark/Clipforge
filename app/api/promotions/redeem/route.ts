/** New user coupon applications are retired; persisted redemption history remains readable. */
export async function POST(): Promise<Response> {
  return Response.json({ error: "coupon_redemption_disabled" }, { status: 410, headers: { "Cache-Control": "no-store" } });
}
