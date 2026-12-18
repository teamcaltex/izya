"use client";

import { useEffect, useRef, useState } from "react";
import { price } from "../lib/store";

const attemptKey = "izya-checkout-id";
const requestKey = "izya-checkout-request";
const legacyKeys = {
  [attemptKey]: "golden-thread-checkout-id",
  [requestKey]: "golden-thread-checkout-request",
};
const scriptUrl = "https://checkout.razorpay.com/v1/checkout.js";
const messages = {
  stock:
    "Some items are unavailable. Review your bag or check this checkout again when inventory is available.",
  invalid:
    "Check the delivery details and use an Indian mobile number and six-digit PIN code.",
  amount: "This total can’t be paid through checkout. Review your bag.",
  mismatch:
    "This payment needs review. Check its status before trying to pay again.",
  verification:
    "The payment response couldn’t be verified. Use Check payment before trying again.",
  preparing: "Razorpay is preparing the payment. Wait a moment and try again.",
  unavailable: "Checkout couldn’t connect. Try again in a moment.",
  signin: "Sign in again to continue checkout.",
  "not-found":
    "We couldn’t find that checkout. Return to your bag and try again.",
};

function remembered(key) {
  try {
    const id = sessionStorage.getItem(key);
    if (id !== null) return id;
    const legacyId = sessionStorage.getItem(legacyKeys[key]);
    if (legacyId !== null) remember(key, legacyId);
    return legacyId;
  } catch {
    return null;
  }
}

function remember(key, id) {
  try {
    if (id) sessionStorage.setItem(key, id);
    else sessionStorage.removeItem(key);
    sessionStorage.removeItem(legacyKeys[key]);
  } catch {}
}

async function currentCheckout(signal) {
  const id = remembered(attemptKey);
  if (id) {
    const response = await fetch(
      "/api/checkout?" + new URLSearchParams({ id }),
      { cache: "no-store", signal },
    );
    if (!response.ok) throw new Error("unavailable");
    const result = await response.json();
    if (
      !result.signedIn ||
      (result.checkout && result.checkout.state !== "abandoned")
    )
      return result;
    remember(attemptKey, null);
    remember(requestKey, null);
  }
  return request(null, signal);
}

let loadingScript;
function loadRazorpay() {
  if (window.Razorpay) return Promise.resolve(window.Razorpay);
  if (!loadingScript) {
    loadingScript = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = scriptUrl;
      script.async = true;
      const timeout = window.setTimeout(failed, 12000);
      function failed() {
        clearTimeout(timeout);
        script.remove();
        reject(new Error("unavailable"));
      }
      script.addEventListener(
        "load",
        () => {
          if (!window.Razorpay) return failed();
          clearTimeout(timeout);
          resolve(window.Razorpay);
        },
        { once: true },
      );
      script.addEventListener("error", failed, { once: true });
      document.head.append(script);
    }).catch((error) => {
      loadingScript = null;
      throw error;
    });
  }
  return loadingScript;
}

async function request(input, signal) {
  const response = await fetch(
    "/api/checkout",
    input
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input),
          signal,
        }
      : { cache: "no-store", signal },
  );
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

export default function Checkout({ enabled, items, showBag, onPaid }) {
  const [account, setAccount] = useState(enabled ? "loading" : "unavailable");
  const [session, setSession] = useState(null);
  const [previous, setPrevious] = useState([]);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const requestId = useRef(null);
  const busy = useRef(false);
  const paid = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    currentCheckout(controller.signal)
      .then(({ signedIn, checkout, previous }) => {
        if (controller.signal.aborted) return;
        setAccount(signedIn ? "signedin" : "guest");
        setPrevious(previous ?? []);
        if (checkout) {
          update(checkout);
        } else if (signedIn) {
          // A stored ID can be an unacknowledged prepare request. Keep it for retry.
          requestId.current = remembered(requestKey);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setAccount("unavailable");
      });
    return () => controller.abort();
  }, [enabled]);

  function update(next) {
    setSession(next.state === "abandoned" ? null : next);
    if (next.state !== "pending") {
      requestId.current = null;
      remember(attemptKey, null);
      remember(requestKey, null);
      if (next.state === "complete" && !paid.current) {
        paid.current = true;
        onPaid(next.lines);
      }
    } else remember(attemptKey, next.id);
  }

  async function run(action, fallback = "") {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setMessage("");
    try {
      await action();
    } catch (error) {
      setMessage(messages[error.message] ?? (fallback || messages.unavailable));
    } finally {
      setPending(false);
      busy.current = false;
    }
  }

  async function submit(event) {
    event.preventDefault();
    const delivery = Object.fromEntries(new FormData(event.currentTarget));
    await run(async () => {
      if (!requestId.current) {
        requestId.current = crypto.randomUUID();
        remember(requestKey, requestId.current);
      }
      const basket = items.map(({ id, quantity }) => ({
        product_id: id,
        quantity,
      }));
      const { checkout } = await request({
        action: "prepare",
        requestId: requestId.current,
        basket,
        delivery,
      });
      update(checkout);
    });
  }

  function check() {
    return run(async () => {
      const { checkout } = await request({ action: "check", id: session.id });
      update(checkout);
      if (checkout.state === "pending") {
        setMessage(
          checkout.paymentPending
            ? "Razorpay is processing this payment. Wait a moment and check again."
            : "No captured payment was found. You can retry the same checkout.",
        );
      }
    });
  }

  function abandon() {
    return run(async () => {
      const { checkout } = await request({ action: "abandon", id: session.id });
      if (checkout.state === "abandoned") {
        remember(attemptKey, null);
        remember(requestKey, null);
        requestId.current = null;
        setSession(null);
        setMessage(
          "Unpaid checkout discarded. You can edit your bag or enter new delivery details.",
        );
        showBag();
        const current = await request();
        setPrevious(current.previous ?? []);
      } else {
        update(checkout);
        if (checkout.paymentPending)
          setMessage(
            "This payment is processing. Check its status before editing your bag.",
          );
      }
    });
  }

  function checkPrevious(id) {
    return run(async () => {
      const { checkout } = await request({ action: "check", id });
      if (checkout.state === "review") {
        setPrevious((old) => old.filter((item) => item.id !== id));
        setMessage(
          "An earlier payment was captured and is on hold. See My orders for the payment record.",
        );
      } else if (checkout.paymentPending) {
        setMessage(
          "Razorpay is still processing the earlier payment. Check again in a moment.",
        );
      } else {
        setMessage("No captured payment was found for that checkout.");
      }
    });
  }

  function pay() {
    return run(async () => {
      const result = await request({ action: "open", id: session.id });
      update(result.checkout);
      if (!result.payment) {
        if (result.checkout.state === "pending")
          setMessage(
            "Razorpay is processing this payment. Check its status in a moment.",
          );
        return;
      }
      const Razorpay = await loadRazorpay();
      let failed = false;

      // The modal owns focus until it closes or returns a payment response.
      await new Promise((resolve, reject) => {
        const modal = new Razorpay({
          key: result.payment.key,
          order_id: result.payment.orderId,
          amount: result.checkout.amount,
          currency: "INR",
          name: "Izya",
          description: "Test Mode payment",
          timeout: 600,
          theme: { color: "#5a281f" },
          handler: (response) => {
            request({ action: "verify", id: session.id, response })
              .then(({ checkout }) => {
                update(checkout);
                if (checkout.state === "pending")
                  setMessage(
                    "Razorpay is processing the payment. Use Check payment to confirm.",
                  );
                resolve();
              })
              .catch(reject);
          },
          modal: {
            ondismiss() {
              setMessage(
                failed
                  ? "The payment failed. Check payment status or try again."
                  : "Payment window closed. You can check the status or retry this checkout.",
              );
              resolve();
            },
          },
        });
        modal.on("payment.failed", () => {
          failed = true;
          setMessage(
            "Payment failed. Close the payment window to check the status or try again.",
          );
        });
        modal.open();
      });
    });
  }

  const sum = items.reduce(
    (amount, item) => amount + item.price_paise * item.quantity,
    0,
  );
  return (
    <section className="narrow account-page checkout-page">
      <h2>Checkout</h2>
      {!enabled || account === "unavailable" ? (
        <>
          <p>Test checkout is currently unavailable.</p>
          {enabled && (
            <button className="btn" onClick={() => location.reload()}>
              Reload checkout
            </button>
          )}
        </>
      ) : account === "loading" ? (
        <p role="status">Loading checkout…</p>
      ) : account === "guest" ? (
        <>
          {!items.length && <p>Your bag is empty.</p>}
          <p>Sign in to place an order or check its payment status.</p>
          <a className="btn" href="/account?checkout=1">
            Sign in to continue
          </a>
        </>
      ) : session && session.state !== "pending" ? (
        <>
          <h3>
            {session.state === "review"
              ? "Payment received. Order needs review."
              : "Test order confirmed"}
          </h3>
          <p>Order {session.orderId.slice(0, 8).toUpperCase()}</p>
          {session.state === "review" && (
            <p>
              Inventory changed while this payment was processing. Check My
              orders for the recorded payment. The order will stay on hold for
              review.
            </p>
          )}
          <a className="btn" href="/account#orders">
            View my orders
          </a>
        </>
      ) : session ? (
        <>
          <p>This is a Razorpay Test Mode payment. Use test payment details.</p>
          <h3>Review your checkout</h3>
          <ul className="checkout-summary">
            {session.lines.map((item) => (
              <li key={item.product_id}>
                {item.product_name} × {item.quantity} ·{" "}
                {price(item.unit_price_paise * item.quantity)}
              </li>
            ))}
          </ul>
          <p>
            <strong>Total {price(session.amount)}</strong>
          </p>
          <div className="checkout-buttons">
            <button
              className="btn"
              onClick={pay}
              disabled={pending || session.paymentPending}
            >
              Pay with Razorpay
            </button>
            <button className="btn light" onClick={check} disabled={pending}>
              Check payment
            </button>
          </div>
          <details>
            <summary>Edit bag or delivery details</summary>
            <p>
              Discard this unpaid checkout to start again. If a payment arrives
              later, it will be held for review.
            </p>
            <button
              className="btn light"
              onClick={abandon}
              disabled={pending || session.paymentPending}
            >
              Discard unpaid checkout
            </button>
          </details>
          {session.paymentPending && (
            <p>Wait for this payment to finish before retrying.</p>
          )}
        </>
      ) : !items.length ? (
        <>
          <p>Your bag is empty.</p>
          <a className="btn" href="#All">
            Browse sarees
          </a>
        </>
      ) : (
        <>
          <p>Test orders use delivery addresses in India.</p>
          <p>
            <strong>Bag subtotal {price(sum)}</strong>
          </p>
          <form onSubmit={submit}>
            <label>
              Full name
              <input name="name" autoComplete="name" maxLength={100} required />
            </label>
            <label>
              Delivery address
              <input
                name="address"
                autoComplete="street-address"
                maxLength={250}
                required
              />
            </label>
            <label>
              City
              <input
                name="city"
                autoComplete="address-level2"
                maxLength={80}
                required
              />
            </label>
            <label>
              State or union territory
              <input
                name="state"
                autoComplete="address-level1"
                maxLength={80}
                required
              />
            </label>
            <label>
              PIN code
              <input
                name="pin"
                autoComplete="postal-code"
                inputMode="numeric"
                pattern="[1-9][0-9]{5}"
                maxLength={6}
                required
              />
            </label>
            <label>
              Mobile number
              <input
                name="phone"
                type="tel"
                autoComplete="tel"
                maxLength={18}
                required
              />
            </label>
            <button className="btn" disabled={pending}>
              Review order
            </button>
          </form>
        </>
      )}
      {account === "signedin" && previous.length > 0 && (
        <details>
          <summary>Earlier checkout attempts</summary>
          {previous.map((item) => (
            <div className="checkout-buttons" key={item.id}>
              <span>
                {price(item.amount_paise)} ·{" "}
                {new Date(item.created_at).toLocaleDateString("en-IN")}
              </span>
              <button
                className="btn light"
                disabled={pending}
                onClick={() => checkPrevious(item.id)}
              >
                Check earlier payment
              </button>
            </div>
          ))}
        </details>
      )}
      {message && <p role="status">{message}</p>}
      {(account !== "signedin" || (!session && items.length > 0)) && (
        <button className="btn light checkout-back" onClick={showBag}>
          Back to bag
        </button>
      )}
    </section>
  );
}
