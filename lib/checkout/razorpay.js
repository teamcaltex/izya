import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

const endpoint = "https://api.razorpay.com/v1";

export function matchesSignature(secret, message, signature) {
  if (
    !secret ||
    typeof signature !== "string" ||
    !/^[a-f0-9]{64}$/i.test(signature)
  ) {
    return false;
  }
  const expected = createHmac("sha256", secret).update(message).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

export function razorpayClient(keyId, secret, send = fetch) {
  if (!/^rzp_test_[A-Za-z0-9]+$/.test(keyId ?? "") || !secret) return null;
  const authorization =
    "Basic " + Buffer.from(keyId + ":" + secret).toString("base64");

  async function request(path, body) {
    const response = await send(endpoint + path, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error("Razorpay request failed");
    return response.json();
  }

  return {
    keyId,
    verifyReturn(sessionOrder, paymentId, signature) {
      return matchesSignature(
        secret,
        sessionOrder + "|" + paymentId,
        signature,
      );
    },
    async findOrder(receipt) {
      const result = await request(
        "/orders?" + new URLSearchParams({ receipt, count: "10" }),
      );
      return result.items.find((order) => order.receipt === receipt);
    },
    createOrder(amount, receipt) {
      return request("/orders", {
        amount,
        receipt,
        currency: "INR",
        partial_payment: false,
      });
    },
    order(id) {
      return request("/orders/" + encodeURIComponent(id));
    },
    payment(id) {
      return request("/payments/" + encodeURIComponent(id));
    },
    async orderPayments(orderId) {
      const result = await request(
        "/orders/" + encodeURIComponent(orderId) + "/payments",
      );
      return result.items;
    },
  };
}
