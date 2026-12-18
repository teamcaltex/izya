alter table public.checkout_sessions
  drop constraint checkout_sessions_state_check,
  add constraint checkout_sessions_state_check
    check (state in ('pending', 'abandoned', 'complete', 'review'));

alter table public.checkout_sessions
  drop constraint checkout_sessions_check,
  add constraint checkout_sessions_lifecycle_check check (
    (state = 'pending' and order_id is null and provider_payment_id is null and shipping_address is not null)
    or (state = 'abandoned' and order_id is null and provider_payment_id is null and shipping_address is null)
    or (state in ('complete', 'review') and order_id is not null and provider_payment_id is not null
      and provider_order_id is not null and shipping_address is null)
  );

create function public.abandon_store_checkout(session_id uuid, buyer uuid)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  provider_id text;
begin
  update public.checkout_sessions set state = 'abandoned', shipping_address = null
    where id = session_id and customer_id = buyer and state = 'pending'
    returning provider_order_id into provider_id;
  if found and provider_id is null then
    delete from public.checkout_lines where checkout_id = session_id;
  end if;
end;
$$;
revoke all on function public.abandon_store_checkout(uuid, uuid) from public, anon, authenticated;
grant execute on function public.abandon_store_checkout(uuid, uuid) to service_role;

create or replace function public.complete_store_checkout(
  session_id uuid, razorpay_order text, razorpay_payment text, paid_amount integer
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  session public.checkout_sessions%rowtype;
  placed_order uuid;
  review boolean;
begin
  select * into strict session from public.checkout_sessions where id = session_id for update;
  if session.provider_order_id is distinct from razorpay_order
    or session.amount_paise is distinct from paid_amount
    or razorpay_payment is null or razorpay_payment !~ '^pay_[A-Za-z0-9]+$' then
    raise exception using message = 'payment_mismatch';
  end if;
  if session.state in ('complete', 'review') then
    if session.provider_payment_id is distinct from razorpay_payment then
      raise exception using message = 'payment_mismatch';
    end if;
    return session.order_id;
  end if;

  perform product.id
    from public.products product join public.checkout_lines line on product.id = line.product_id
    where line.checkout_id = session_id order by product.id for no key update of product;
  select session.state = 'abandoned' or exists (
    select 1 from public.products product join public.checkout_lines line on product.id = line.product_id
    where line.checkout_id = session_id
      and product.stock_quantity - store_private.reserved_stock(product.id, session_id) < line.quantity
  ) into review;

  insert into public.orders (customer_id, status, total_paise, shipping_address, payment_status, payment_review)
    values (session.customer_id, case when review then 'cancelled' else 'pending' end,
      session.amount_paise, session.shipping_address, 'captured', review)
    returning id into placed_order;

  insert into public.order_items (order_id, product_id, sku, product_name, unit_price_paise, quantity)
    select placed_order, product_id, sku, product_name, unit_price_paise, quantity
    from public.checkout_lines where checkout_id = session_id;

  update public.checkout_sessions set state = case when review then 'review' else 'complete' end,
    provider_payment_id = razorpay_payment, order_id = placed_order, shipping_address = null
    where id = session_id;

  if not review then
    update public.products product set stock_quantity = product.stock_quantity - line.quantity
      from public.checkout_lines line where line.checkout_id = session_id and product.id = line.product_id;
  end if;
  -- The durable order lines hold the purchase snapshot and permit later product removal.
  delete from public.checkout_lines where checkout_id = session_id;
  return placed_order;
end;
$$;
