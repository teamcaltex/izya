import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { matchesSignature, razorpayClient } from "../lib/checkout/razorpay.js";
import { checkoutInput } from "../lib/checkout/validation.js";

const sign = (key, value) =>
  createHmac("sha256", key).update(value).digest("hex");

test("checkout signatures bind payment to the stored provider order", () => {
  const secret = "fixture-signing-key";
  const provider = razorpayClient("rzp_test_fixture", secret);
  const signature = sign(secret, "order_Fixture|pay_Fixture");
  assert(provider.verifyReturn("order_Fixture", "pay_Fixture", signature));
  assert(!provider.verifyReturn("order_Other", "pay_Fixture", signature));
  assert(!provider.verifyReturn("order_Fixture", "pay_Other", signature));
  assert(!provider.verifyReturn("order_Fixture", "pay_Fixture", "invalid"));
  assert.equal(razorpayClient("rzp_live_fixture", secret), null);
});

test("webhook signature covers the original bytes", () => {
  const secret = "fixture-webhook-key";
  const body = Buffer.from('{"event": "payment.captured"}');
  const signature = sign(secret, body);
  assert(matchesSignature(secret, body, signature));
  assert(
    !matchesSignature(
      secret,
      Buffer.from('{"event":"payment.captured"}'),
      signature,
    ),
  );
});

test("provider order creation uses INR and exact paise with partial payments disabled", async () => {
  const provider = razorpayClient(
    "rzp_test_fixture",
    "fixture-key",
    async (url, request) => {
      assert.equal(url, "https://api.razorpay.com/v1/orders");
      assert.equal(request.method, "POST");
      assert.deepEqual(JSON.parse(request.body), {
        amount: 12500,
        currency: "INR",
        receipt: "gt_fixture",
        partial_payment: false,
      });
      return Response.json({ id: "order_Fixture" });
    },
  );
  assert.deepEqual(await provider.createOrder(12500, "gt_fixture"), {
    id: "order_Fixture",
  });
});

test("checkout collects only valid delivery details and unique item quantities", () => {
  const item = {
    product_id: "82000000-0000-4000-8000-000000000001",
    quantity: 1,
  };
  const basket = {
    requestId: "83000000-0000-4000-8000-000000000001",
    basket: [item],
    delivery: {
      name: "Fixture",
      address: "Fixture street",
      city: "Kochi",
      state: "Kerala",
      pin: "682001",
      phone: "+91 90000 00000",
    },
  };
  assert.equal(checkoutInput(basket).delivery.phone, "9000000000");
  assert.equal(checkoutInput({ ...basket, basket: [item, item] }), null);
  assert.equal(
    checkoutInput({ ...basket, basket: [{ ...item, quantity: 0 }] }),
    null,
  );
  assert.equal(
    checkoutInput({
      ...basket,
      delivery: { ...basket.delivery, pin: "000000" },
    }),
    null,
  );
});
