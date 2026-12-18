const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const providerOrder = /^order_[A-Za-z0-9]{1,60}$/;
const providerPayment = /^pay_[A-Za-z0-9]{1,60}$/;
const text = (input) => (typeof input === "string" ? input.trim() : "");

export const validId = (id) => typeof id === "string" && uuid.test(id);
export const validProviderOrder = (id) =>
  typeof id === "string" && providerOrder.test(id);
export const validProviderPayment = (id) =>
  typeof id === "string" && providerPayment.test(id);

export function checkoutInput(input) {
  if (
    !validId(input.requestId) ||
    !Array.isArray(input.basket) ||
    !input.basket.length ||
    input.basket.length > 30
  )
    return null;

  const ids = new Set();
  for (const item of input.basket) {
    if (
      !validId(item?.product_id) ||
      !Number.isInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > 99 ||
      ids.has(item.product_id)
    )
      return null;
    ids.add(item.product_id);
  }
  const delivery = {
    name: text(input.delivery?.name),
    address: text(input.delivery?.address),
    city: text(input.delivery?.city),
    state: text(input.delivery?.state),
    pin: text(input.delivery?.pin),
    phone: text(input.delivery?.phone)
      .replace(/[ ()-]/g, "")
      .replace(/^\+91/, ""),
  };
  if (
    !delivery.name ||
    delivery.name.length > 100 ||
    !delivery.address ||
    delivery.address.length > 250 ||
    !delivery.city ||
    delivery.city.length > 80 ||
    !delivery.state ||
    delivery.state.length > 80 ||
    !/^[1-9]\d{5}$/.test(delivery.pin) ||
    !/^[6-9]\d{9}$/.test(delivery.phone)
  )
    return null;

  return { requestId: input.requestId, basket: input.basket, delivery };
}
