-- Run after applying the checkout migration. All fixtures roll back.
begin;

insert into auth.users (id, email, email_confirmed_at, created_at)
values
  ('81000000-0000-4000-8000-000000000001', 'checkout-sql-fixture@example.invalid', now(), now()),
  ('81000000-0000-4000-8000-000000000002', 'checkout-sql-other@example.invalid', now(), now());

insert into public.products (id, sku, name, fabric, color, price_paise, stock_quantity, is_active)
values
  ('82000000-0000-4000-8000-000000000001', 'CHECK-PAY-1', 'Checkout fixture', 'Silk', 'Gold', 12500, 2, true),
  ('82000000-0000-4000-8000-000000000002', 'CHECK-PAY-2', 'Late checkout fixture', 'Silk', 'Blue', 9000, 1, true);

set local role authenticated;
set local request.jwt.claim.sub = '81000000-0000-4000-8000-000000000001';
do $$
begin
  begin
    perform id from public.checkout_sessions;
    raise exception 'A customer can read protected checkout rows';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.complete_store_checkout(
      '81000000-0000-4000-8000-000000000001', 'order_Fixture', 'pay_Fixture', 12500
    );
    raise exception 'A customer can finalize a payment directly';
  exception when insufficient_privilege then null;
  end;
end;
$$;

set local role service_role;
do $$
declare
  buyer uuid := '81000000-0000-4000-8000-000000000001';
  other_buyer uuid := '81000000-0000-4000-8000-000000000002';
  first_request uuid := '83000000-0000-4000-8000-000000000001';
  buyer_basket jsonb := '[{"product_id":"82000000-0000-4000-8000-000000000001","quantity":2}]';
  late_basket jsonb := '[{"product_id":"82000000-0000-4000-8000-000000000002","quantity":1}]';
  address jsonb := '{"name":"Checkout fixture"}';
  checkout uuid;
  late_checkout uuid;
  discarded_checkout uuid;
  order_id uuid;
  late_order_id uuid;
begin
  checkout := public.begin_store_checkout(buyer, first_request, buyer_basket, address);
  if not exists (
    select 1 from public.checkout_sessions where id = checkout and amount_paise = 25000
  ) then raise exception 'Basket price was not calculated from the catalog'; end if;
  if public.begin_store_checkout(buyer, '83000000-0000-4000-8000-000000000002', buyer_basket, address)
    <> checkout then raise exception 'Another request opened a duplicate checkout'; end if;
  if (select stock_quantity from public.products where sku = 'CHECK-PAY-1') <> 2 then
    raise exception 'An unpaid checkout reduced stored stock';
  end if;

  begin
    perform public.begin_store_checkout(
      other_buyer, '83000000-0000-4000-8000-000000000003', buyer_basket, address
    );
    raise exception 'Two shoppers could reserve the same stock';
  exception when raise_exception then
    if sqlerrm <> 'stock_unavailable' then raise; end if;
  end;
  begin
    update public.products set stock_quantity = 0 where sku = 'CHECK-PAY-1';
    raise exception 'An inventory adjustment broke an active reservation';
  exception when check_violation then null;
  end;

  if not public.claim_checkout_provider(checkout) then raise exception 'Could not claim provider creation'; end if;
  if public.claim_checkout_provider(checkout) then raise exception 'Provider creation could be claimed twice'; end if;
  if public.attach_checkout_provider(checkout, 'order_CheckoutFixture1') <> 'order_CheckoutFixture1'
    or public.attach_checkout_provider(checkout, 'order_DuplicateFixture') <> 'order_CheckoutFixture1' then
    raise exception 'The checkout was reattached to a different provider order';
  end if;
  begin
    perform public.complete_store_checkout(checkout, 'order_DuplicateFixture', 'pay_CheckoutFixture1', 25000);
    raise exception 'A different provider order finalized checkout';
  exception when raise_exception then
    if sqlerrm <> 'payment_mismatch' then raise; end if;
  end;

  order_id := public.complete_store_checkout(checkout, 'order_CheckoutFixture1', 'pay_CheckoutFixture1', 25000);
  if public.complete_store_checkout(checkout, 'order_CheckoutFixture1', 'pay_CheckoutFixture1', 25000)
    <> order_id then raise exception 'Capture replay created another order'; end if;
  if (select stock_quantity from public.products where sku = 'CHECK-PAY-1') <> 0 then
    raise exception 'Captured checkout did not deduct the correct stock exactly once';
  end if;
  if public.begin_store_checkout(buyer, first_request, buyer_basket, address) <> checkout then
    raise exception 'A retried request after capture could create a second checkout';
  end if;
  if not exists (
    select 1 from public.orders where id = order_id and payment_status = 'captured'
      and status = 'pending' and not payment_review
  ) then raise exception 'Payment and fulfillment state were not recorded independently'; end if;

  discarded_checkout := public.begin_store_checkout(
    other_buyer, '83000000-0000-4000-8000-000000000005', late_basket, address
  );
  perform public.abandon_store_checkout(discarded_checkout, other_buyer);
  if public.attach_checkout_provider(discarded_checkout, 'order_DiscardedFixture') is not null then
    raise exception 'A discarded checkout could be opened after cancellation';
  end if;
  if exists (
    select 1 from public.checkout_lines where checkout_id = discarded_checkout
  ) then raise exception 'A discarded checkout without a payment left stale lines'; end if;

  late_checkout := public.begin_store_checkout(
    buyer, '83000000-0000-4000-8000-000000000004', late_basket, address
  );
  perform public.attach_checkout_provider(late_checkout, 'order_LateFixture');
  update public.checkout_sessions set reserved_until = now() - interval '1 minute' where id = late_checkout;
  update public.products set stock_quantity = 0 where sku = 'CHECK-PAY-2';
  if public.renew_store_checkout(late_checkout, buyer) then
    raise exception 'Expired checkout reopened without available stock';
  end if;
  late_order_id := public.complete_store_checkout(late_checkout, 'order_LateFixture', 'pay_LateFixture', 9000);
  if not exists (
    select 1 from public.orders where id = late_order_id and payment_status = 'captured'
      and status = 'cancelled' and payment_review
  ) then raise exception 'A capture after inventory was lost could enter fulfillment'; end if;
  if (select stock_quantity from public.products where sku = 'CHECK-PAY-2') <> 0 then
    raise exception 'The review path deducted stock';
  end if;
  update public.products set stock_quantity = 1 where sku = 'CHECK-PAY-2';
  discarded_checkout := public.begin_store_checkout(
    other_buyer, '83000000-0000-4000-8000-000000000006', late_basket, address
  );
  perform public.attach_checkout_provider(discarded_checkout, 'order_DiscardedFixture');
  perform public.abandon_store_checkout(discarded_checkout, other_buyer);
  if public.begin_store_checkout(other_buyer, '83000000-0000-4000-8000-000000000007', late_basket, address)
    = discarded_checkout then raise exception 'An abandoned provider order blocked a replacement'; end if;
  late_order_id := public.complete_store_checkout(discarded_checkout, 'order_DiscardedFixture', 'pay_DiscardedFixture', 9000);
  if not exists (
    select 1 from public.orders where id = late_order_id and payment_review and shipping_address is null
  ) or (select stock_quantity from public.products where sku = 'CHECK-PAY-2') <> 1 then
    raise exception 'Late capture for a discarded checkout could enter fulfillment or deduct stock';
  end if;
end;
$$;

rollback;
select 'checkout access, reservation, replay and late capture checks passed' as result;
