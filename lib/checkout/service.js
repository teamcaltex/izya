import "server-only";
import { validProviderOrder, validProviderPayment } from "./validation.js";

const fields =
  "id, customer_id, amount_paise, state, provider_order_id, order_id, checkout_lines(product_id, product_name, quantity, unit_price_paise), orders(order_items(product_id, product_name, quantity, unit_price_paise))";

export class CheckoutError extends Error {
  constructor(key, status) {
    super(key);
    this.status = status;
  }
}

export function clientCheckout(session, paymentPending = false) {
  return {
    id: session.id,
    amount: session.amount_paise,
    state: session.state,
    orderId: session.order_id,
    lines:
      session.state === "pending"
        ? session.checkout_lines
        : (session.orders?.order_items ?? []),
    paymentPending,
  };
}

export function checkoutService(db, razorpay) {
  async function rpc(name, args) {
    const { data, error } = await db.rpc(name, args);
    if (error?.message === "stock_unavailable")
      throw new CheckoutError("stock", 409);
    if (error?.message === "invalid_amount")
      throw new CheckoutError("amount", 400);
    if (error) throw new Error("Checkout database request failed");
    return data;
  }

  async function load(query) {
    const { data, error } = await query.maybeSingle();
    if (error) throw new Error("Checkout database read failed");
    return data;
  }

  async function previousCheckouts(buyer) {
    const { data, error } = await db
      .from("checkout_sessions")
      .select("id, amount_paise, created_at")
      .eq("customer_id", buyer)
      .eq("state", "abandoned")
      .not("provider_order_id", "is", null)
      .order("created_at", { ascending: false })
      .limit(10);
    if (error) throw new Error("Could not read previous checkouts");
    return data;
  }

  function findForBuyer(buyer, id) {
    const byBuyer = db
      .from("checkout_sessions")
      .select(fields)
      .eq("customer_id", buyer);
    return load(id ? byBuyer.eq("id", id) : byBuyer.eq("state", "pending"));
  }

  async function requireCheckout(buyer, id) {
    const session = await findForBuyer(buyer, id);
    if (!session) throw new CheckoutError("not-found", 404);
    return session;
  }

  async function prepare(buyer, { requestId, basket, delivery }) {
    const id = await rpc("begin_store_checkout", {
      buyer,
      checkout_request: requestId,
      basket,
      delivery,
    });
    return requireCheckout(buyer, id);
  }

  function checkOrder(order, session) {
    const receipt = "gt_" + session.id.replaceAll("-", "");
    if (
      !validProviderOrder(order?.id) ||
      order.receipt !== receipt ||
      order.amount !== session.amount_paise ||
      order.currency !== "INR" ||
      (session.provider_order_id && session.provider_order_id !== order.id)
    ) {
      throw new CheckoutError("mismatch", 409);
    }
  }

  function matchesPayment(payment, session) {
    return (
      validProviderPayment(payment.id) &&
      payment.order_id === session.provider_order_id &&
      payment.amount === session.amount_paise &&
      payment.currency === "INR" &&
      payment.amount_refunded === 0
    );
  }

  async function reconcile(session, payment) {
    if (
      ["complete", "review"].includes(session.state) ||
      !session.provider_order_id
    )
      return clientCheckout(session);
    const payments = payment
      ? [payment]
      : await razorpay.orderPayments(session.provider_order_id);
    const captured = payments.find((item) => item.status === "captured");
    const authorized = payments.some(
      (item) => item.status === "authorized" && matchesPayment(item, session),
    );
    if (!captured) return clientCheckout(session, authorized);

    if (!matchesPayment(captured, session) || captured.captured !== true) {
      throw new CheckoutError("mismatch", 409);
    }
    const order = await razorpay.order(session.provider_order_id);
    checkOrder(order, session);
    if (
      order.status !== "paid" ||
      order.amount_paid !== session.amount_paise ||
      order.amount_due !== 0
    ) {
      return clientCheckout(session, true);
    }

    await rpc("complete_store_checkout", {
      session_id: session.id,
      razorpay_order: session.provider_order_id,
      razorpay_payment: captured.id,
      paid_amount: captured.amount,
    });
    return clientCheckout(
      await requireCheckout(session.customer_id, session.id),
    );
  }

  async function open(buyer, id) {
    let session = await requireCheckout(buyer, id);
    const status = await reconcile(session);
    if (status.state !== "pending" || status.paymentPending)
      return { checkout: status };

    if (!(await rpc("renew_store_checkout", { session_id: id, buyer }))) {
      session = await requireCheckout(buyer, id);
      if (session.state !== "pending")
        return { checkout: clientCheckout(session) };
      throw new CheckoutError("stock", 409);
    }
    if (!session.provider_order_id) {
      const claimed = await rpc("claim_checkout_provider", { session_id: id });
      if (claimed) {
        const receipt = "gt_" + id.replaceAll("-", "");
        const order =
          (await razorpay.findOrder(receipt)) ??
          (await razorpay.createOrder(session.amount_paise, receipt));
        checkOrder(order, session);
        await rpc("attach_checkout_provider", {
          session_id: id,
          razorpay_order: order.id,
        });
      }
      session = await requireCheckout(buyer, id);
      if (session.state !== "pending")
        return { checkout: clientCheckout(session) };
      if (!session.provider_order_id) throw new CheckoutError("preparing", 409);
      const current = await reconcile(session);
      if (current.state !== "pending" || current.paymentPending)
        return { checkout: current };
    }
    return {
      checkout: clientCheckout(session),
      payment: { key: razorpay.keyId, orderId: session.provider_order_id },
    };
  }

  async function check(buyer, id) {
    return reconcile(await requireCheckout(buyer, id));
  }

  async function abandon(buyer, id) {
    const session = await requireCheckout(buyer, id);
    const status = await reconcile(session);
    if (status.state !== "pending" || status.paymentPending) return status;
    await rpc("abandon_store_checkout", { session_id: session.id, buyer });
    return clientCheckout(await requireCheckout(buyer, id));
  }

  async function verify(buyer, id, response) {
    const session = await requireCheckout(buyer, id);
    const paymentId = response?.razorpay_payment_id;
    if (
      !session.provider_order_id ||
      session.provider_order_id !== response?.razorpay_order_id ||
      !validProviderPayment(paymentId) ||
      !razorpay.verifyReturn(
        session.provider_order_id,
        paymentId,
        response?.razorpay_signature,
      )
    ) {
      throw new CheckoutError("verification", 400);
    }
    if (["complete", "review"].includes(session.state))
      return clientCheckout(session);

    const payment = await razorpay.payment(paymentId);
    if (payment.id !== paymentId || !matchesPayment(payment, session))
      throw new CheckoutError("mismatch", 409);
    return reconcile(session, payment);
  }

  async function webhook(orderId, paymentId) {
    if (
      !validProviderOrder(orderId) ||
      (paymentId && !validProviderPayment(paymentId))
    )
      return;
    const session = await load(
      db
        .from("checkout_sessions")
        .select(fields)
        .eq("provider_order_id", orderId),
    );
    if (!session || ["complete", "review"].includes(session.state)) return;
    const payment = paymentId ? await razorpay.payment(paymentId) : null;
    if (
      payment &&
      (payment.id !== paymentId || !matchesPayment(payment, session))
    ) {
      throw new CheckoutError("mismatch", 409);
    }
    const result = await reconcile(session, payment);
    if (["pending", "abandoned"].includes(result.state))
      throw new Error("Capture awaiting reconciliation");
  }

  return {
    findForBuyer,
    previousCheckouts,
    prepare,
    open,
    check,
    abandon,
    verify,
    webhook,
  };
}
