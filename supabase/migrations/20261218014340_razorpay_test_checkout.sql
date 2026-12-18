alter table public.orders
  add column payment_status text not null default 'unrecorded'
    check (payment_status in ('unrecorded', 'captured')),
  add column shipping_address jsonb check (jsonb_typeof(shipping_address) = 'object'),
  add column payment_review boolean not null default false
    check (not payment_review or (payment_status = 'captured' and status = 'cancelled'));

-- These tables are accessed only by the checkout server. A reservation holds
-- availability temporarily without decrementing the product's stock quantity.
create table public.checkout_sessions (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references auth.users (id) on delete cascade,
  amount_paise integer not null check (amount_paise >= 100),
  shipping_address jsonb check (jsonb_typeof(shipping_address) = 'object'),
  reserved_until timestamptz not null,
  state text not null default 'pending' check (state in ('pending', 'complete', 'review')),
  provider_order_id text unique check (provider_order_id ~ '^order_[A-Za-z0-9]+$'),
  provider_claimed_at timestamptz,
  provider_payment_id text unique check (provider_payment_id ~ '^pay_[A-Za-z0-9]+$'),
  order_id uuid unique references public.orders (id) on delete restrict,
  created_at timestamptz not null default now(),
  check (
    (state = 'pending' and order_id is null and provider_payment_id is null and shipping_address is not null)
    or (state <> 'pending' and order_id is not null and provider_payment_id is not null
      and provider_order_id is not null and shipping_address is null)
  )
);

create unique index checkout_one_pending_per_customer on public.checkout_sessions (customer_id)
  where state = 'pending';
create index checkout_sessions_customer_idx on public.checkout_sessions (customer_id);

create table public.checkout_lines (
  checkout_id uuid not null references public.checkout_sessions (id) on delete cascade,
  product_id uuid not null references public.products (id) on delete restrict,
  sku text not null,
  product_name text not null,
  unit_price_paise integer not null check (unit_price_paise > 0),
  quantity integer not null check (quantity between 1 and 99),
  primary key (checkout_id, product_id)
);
create index checkout_lines_product_idx on public.checkout_lines (product_id);

create table public.checkout_requests (
  customer_id uuid not null references auth.users (id) on delete cascade,
  request_id uuid not null,
  checkout_id uuid not null references public.checkout_sessions (id) on delete cascade,
  primary key (customer_id, request_id)
);
create index checkout_requests_checkout_idx on public.checkout_requests (checkout_id);

alter table public.checkout_sessions enable row level security;
alter table public.checkout_lines enable row level security;
alter table public.checkout_requests enable row level security;

revoke all on public.checkout_sessions, public.checkout_lines, public.checkout_requests
  from public, anon, authenticated, service_role;
grant select, insert, update on public.checkout_sessions to service_role;
grant select, insert, delete on public.checkout_lines to service_role;
grant select, insert on public.checkout_requests to service_role;
grant select on public.orders, public.order_items, public.products to service_role;
grant insert on public.orders, public.order_items to service_role;
grant update (stock_quantity) on public.products to service_role;
grant usage on schema store_private to service_role;

create function store_private.reserved_stock(product uuid, excluding_checkout uuid)
returns bigint
language sql
stable
security invoker
set search_path = ''
as $$
  select coalesce(sum(line.quantity), 0)
  from public.checkout_lines line
  join public.checkout_sessions session on session.id = line.checkout_id
  where line.product_id = product
    and line.checkout_id is distinct from excluding_checkout
    and session.state = 'pending' and session.reserved_until > now()
$$;
revoke all on function store_private.reserved_stock(uuid, uuid) from public, anon, authenticated;
grant execute on function store_private.reserved_stock(uuid, uuid) to service_role;

create function store_private.protect_reserved_stock()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.stock_quantity < old.stock_quantity
    and new.stock_quantity < store_private.reserved_stock(old.id, null) then
    raise check_violation using message = 'Stock is reserved for checkout';
  end if;
  return new;
end;
$$;
revoke all on function store_private.protect_reserved_stock() from public, anon, authenticated, service_role;
create trigger protect_store_reserved_stock before update of stock_quantity on public.products
  for each row execute function store_private.protect_reserved_stock();

create function public.begin_store_checkout(
  buyer uuid, checkout_request uuid, basket jsonb, delivery jsonb
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  session_id uuid;
  requested_count integer;
  found_count integer;
  amount bigint;
  quoted_lines jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('store-checkout-' || buyer::text, 0));
  select checkout_id into session_id from public.checkout_requests
    where customer_id = buyer and request_id = checkout_request;
  if found then return session_id; end if;

  select id into session_id from public.checkout_sessions
    where customer_id = buyer and state = 'pending' for update;
  if not found then
    if jsonb_typeof(basket) is distinct from 'array' or jsonb_typeof(delivery) is distinct from 'object' then
      raise exception using message = 'invalid_checkout';
    end if;
    requested_count := jsonb_array_length(basket);
    if requested_count not between 1 and 30 or exists (
      select 1 from jsonb_to_recordset(basket) as item(product_id uuid, quantity integer)
      where item.product_id is null or item.quantity is null or item.quantity not between 1 and 99
    ) then
      raise exception using message = 'invalid_checkout';
    end if;

    perform product.id
      from public.products product
      join jsonb_to_recordset(basket) as item(product_id uuid, quantity integer) on item.product_id = product.id
      order by product.id for no key update of product;
    select count(distinct product.id), sum(product.price_paise::bigint * item.quantity),
      jsonb_agg(jsonb_build_object(
        'product_id', product.id, 'sku', product.sku, 'product_name', product.name,
        'unit_price_paise', product.price_paise, 'quantity', item.quantity
      ))
      into found_count, amount, quoted_lines
      from public.products product
      join jsonb_to_recordset(basket) as item(product_id uuid, quantity integer) on item.product_id = product.id
      where product.is_active
        and product.stock_quantity - store_private.reserved_stock(product.id, null) >= item.quantity;
    if found_count <> requested_count then
      raise exception using message = 'stock_unavailable';
    end if;
    if amount not between 100 and 2147483647 then
      raise exception using message = 'invalid_amount';
    end if;
    insert into public.checkout_sessions (customer_id, shipping_address, amount_paise, reserved_until)
      values (buyer, delivery, amount, now() + interval '15 minutes')
      returning id into session_id;
    insert into public.checkout_lines (checkout_id, product_id, sku, product_name, unit_price_paise, quantity)
      select session_id, item.product_id, item.sku, item.product_name, item.unit_price_paise, item.quantity
      from jsonb_to_recordset(quoted_lines) as item(
        product_id uuid, sku text, product_name text, unit_price_paise integer, quantity integer
      );
  end if;

  insert into public.checkout_requests (customer_id, request_id, checkout_id)
    values (buyer, checkout_request, session_id);
  return session_id;
end;
$$;

create function public.renew_store_checkout(session_id uuid, buyer uuid)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  session public.checkout_sessions%rowtype;
begin
  select * into session from public.checkout_sessions
    where id = session_id and customer_id = buyer for update;
  if not found or session.state <> 'pending' then return false; end if;
  if session.reserved_until > now() then return true; end if;

  perform product.id
    from public.products product join public.checkout_lines line on product.id = line.product_id
    where line.checkout_id = session_id order by product.id for no key update of product;
  if exists (
    select 1 from public.products product join public.checkout_lines line on product.id = line.product_id
    where line.checkout_id = session_id
      and (not product.is_active
        or product.stock_quantity - store_private.reserved_stock(product.id, session_id) < line.quantity)
  ) then return false; end if;

  update public.checkout_sessions set reserved_until = now() + interval '15 minutes'
    where id = session_id;
  return true;
end;
$$;

create function public.claim_checkout_provider(session_id uuid)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
begin
  update public.checkout_sessions set provider_claimed_at = now()
    where id = session_id and state = 'pending' and provider_order_id is null
      and (provider_claimed_at is null or provider_claimed_at < now() - interval '45 seconds');
  return found;
end;
$$;

create function public.attach_checkout_provider(session_id uuid, razorpay_order text)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  attached_id text;
begin
  update public.checkout_sessions set provider_order_id = coalesce(provider_order_id, razorpay_order)
    where id = session_id and state = 'pending'
    returning provider_order_id into attached_id;
  return attached_id;
end;
$$;

create function public.complete_store_checkout(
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
  if session.state <> 'pending' then
    if session.provider_payment_id is distinct from razorpay_payment then
      raise exception using message = 'payment_mismatch';
    end if;
    return session.order_id;
  end if;

  perform product.id
    from public.products product join public.checkout_lines line on product.id = line.product_id
    where line.checkout_id = session_id order by product.id for no key update of product;
  select exists (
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

revoke all on function public.begin_store_checkout(uuid, uuid, jsonb, jsonb),
  public.renew_store_checkout(uuid, uuid), public.claim_checkout_provider(uuid),
  public.attach_checkout_provider(uuid, text), public.complete_store_checkout(uuid, text, text, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.begin_store_checkout(uuid, uuid, jsonb, jsonb),
  public.renew_store_checkout(uuid, uuid), public.claim_checkout_provider(uuid),
  public.attach_checkout_provider(uuid, text), public.complete_store_checkout(uuid, text, text, integer)
  to service_role;
