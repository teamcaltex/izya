import { checkout } from "../../../../lib/checkout/config";
import { matchesSignature } from "../../../../lib/checkout/razorpay";

export async function POST(request) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!checkout || !secret) return new Response(null, { status: 503 });
  const body = Buffer.from(await request.arrayBuffer());
  if (body.length > 128000) return new Response(null, { status: 413 });
  if (
    !matchesSignature(secret, body, request.headers.get("x-razorpay-signature"))
  ) {
    return new Response(null, { status: 401 });
  }

  let event;
  try {
    event = JSON.parse(body.toString("utf8"));
  } catch {
    return new Response(null, { status: 400 });
  }
  if (!["payment.captured", "order.paid"].includes(event?.event)) {
    return new Response(null, { status: 204 });
  }
  const payment = event.payload?.payment?.entity;
  const orderId = payment?.order_id ?? event.payload?.order?.entity?.id;
  try {
    await checkout.webhook(orderId, payment?.id);
    return new Response(null, { status: 204 });
  } catch {
    // Leave the event unacknowledged so Razorpay retries a transient failure.
    return new Response(null, { status: 503 });
  }
}
