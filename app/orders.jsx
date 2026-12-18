import { orderStatusLabels, price, storeDate } from "../lib/store";

export function Orders({ orders, controls, customer, showDelivery }) {
  if (!orders.length) return <p>No orders yet.</p>;
  return (
    <div className="order-list">
      {orders.map((order) => (
        <article className="management-card" key={order.id}>
          <div className="row">
            <h3>Order {order.id.slice(0, 8).toUpperCase()}</h3>
            <span>{orderStatusLabels[order.status]}</span>
          </div>
          <p>
            <time dateTime={order.created_at}>
              {storeDate(order.created_at)}
            </time>
          </p>
          {customer && <p>{customer(order)}</p>}
          {order.payment_status === "captured" && <p>Payment captured</p>}
          {order.payment_review && (
            <p role="status">
              Inventory review required. This order is on hold.
            </p>
          )}
          {showDelivery && order.shipping_address && (
            <details>
              <summary>Delivery details</summary>
              <p>
                {order.shipping_address.name} · {order.shipping_address.phone}
              </p>
              <p>
                {order.shipping_address.address}, {order.shipping_address.city},{" "}
                {order.shipping_address.state} {order.shipping_address.pin}
              </p>
            </details>
          )}
          <ul>
            {order.order_items.map((item) => (
              <li key={item.id}>
                {item.product_name} · {item.sku} · {item.quantity} ×{" "}
                {price(item.unit_price_paise)}
              </li>
            ))}
          </ul>
          <p>
            <strong>{price(order.total_paise)}</strong>
          </p>
          {controls?.(order)}
        </article>
      ))}
    </div>
  );
}
