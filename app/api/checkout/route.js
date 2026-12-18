import { NextResponse } from "next/server";
import { storeSession } from "../../../lib/supabase";
import { checkout } from "../../../lib/checkout/config";
import { CheckoutError, clientCheckout } from "../../../lib/checkout/service";
import { checkoutInput, validId } from "../../../lib/checkout/validation";

const reply = (body, status = 200) =>
  NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });

function failure(error) {
  if (error instanceof CheckoutError)
    return reply({ error: error.message }, error.status);
  return reply({ error: "unavailable" }, 503);
}

export async function GET(request) {
  if (!checkout) return reply({ error: "unavailable" }, 503);
  const { user } = await storeSession();
  if (!user || user.is_anonymous) return reply({ signedIn: false });
  const id = request.nextUrl.searchParams.get("id");
  if (id && !validId(id)) return reply({ error: "not-found" }, 404);
  try {
    const [session, previous] = await Promise.all([
      checkout.findForBuyer(user.id, id),
      checkout.previousCheckouts(user.id),
    ]);
    return reply({
      signedIn: true,
      previous,
      checkout: session ? clientCheckout(session) : null,
    });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request) {
  const allowedOrigin = new URL(process.env.SITE_URL ?? request.url).origin;
  if (
    request.headers.get("origin") !== allowedOrigin ||
    !request.headers
      .get("content-type")
      ?.toLowerCase()
      .startsWith("application/json")
  ) {
    return reply({ error: "invalid" }, 403);
  }
  if (!checkout) return reply({ error: "unavailable" }, 503);
  const { user } = await storeSession();
  if (!user || user.is_anonymous) return reply({ error: "signin" }, 401);
  const body = await request.text();
  if (body.length > 14000) return reply({ error: "invalid" }, 413);
  let input;
  try {
    input = JSON.parse(body);
  } catch {
    return reply({ error: "invalid" }, 400);
  }
  if (!input || Array.isArray(input) || typeof input !== "object")
    return reply({ error: "invalid" }, 400);

  try {
    if (input.action === "prepare") {
      const details = checkoutInput(input);
      if (!details) return reply({ error: "invalid" }, 400);
      return reply({
        checkout: clientCheckout(await checkout.prepare(user.id, details)),
      });
    }
    if (!validId(input.id)) return reply({ error: "not-found" }, 404);
    if (input.action === "open")
      return reply(await checkout.open(user.id, input.id));
    if (input.action === "abandon")
      return reply({ checkout: await checkout.abandon(user.id, input.id) });
    if (input.action === "check")
      return reply({ checkout: await checkout.check(user.id, input.id) });
    if (input.action === "verify")
      return reply({
        checkout: await checkout.verify(user.id, input.id, input.response),
      });
    return reply({ error: "invalid" }, 400);
  } catch (error) {
    return failure(error);
  }
}
