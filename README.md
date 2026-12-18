# The Golden Thread by Caltex

The Next.js storefront reads published products from Supabase. Customers can sign in, update their profile and view their orders. Store administrators can publish and archive products, adjust stock, view confirmed customer accounts and advance order status at `/admin`.

The bag and wishlist stay in the current browser. Signed-in customers can use Razorpay Test Mode checkout. Captured test payments create order records in Supabase.

## Run the app

1. Use Node.js 22 or newer and run `npm ci`.
2. Copy `.env.example` to `.env.local`. Set the Supabase project URL and its publishable key. Leave `SITE_URL=http://localhost:3086` for the preview.
3. Run `npm run dev -- -p 3086` and open [the local storefront](http://localhost:3086).

For a fully local database, run `supabase start` and take the local API URL and public key from `supabase status`. The configuration uses API port 57421 and [the local email viewer](http://localhost:57424). Migrations create the schema with an empty catalog.

## Hosted Supabase

Phase 1 uses [The Golden Thread](https://supabase.com/dashboard/project/qzfkhujkwtrwdeieeswk) in the Caltex organization. After verifying the project in the dashboard, apply subsequent migrations with `supabase db push --remote=qzfkhujkwtrwdeieeswk` using Supabase CLI v3. The app uses the publishable key. Keep any management token, database password and secret API key outside app environment variables.

The hosted Free project uses Supabase’s default confirmation and password-reset emails. The account callback handles those links with PKCE. Use the same browser to open a default link. Configure [custom SMTP](https://supabase.com/dashboard/project/qzfkhujkwtrwdeieeswk/auth/smtp) before sending Auth email to the public. After configuring the sender, you can apply the branded templates in `supabase/templates`. Set both `SITE_URL` and the Supabase Auth Site URL to the final storefront origin at deployment and allow the corresponding `/account/confirm` redirect.

## Give an account administrator access

Create or confirm the intended administrator in **Authentication → Users** in the verified project. Copy their exact user UUID. In that project’s SQL Editor, replace the placeholder, run this query and verify it returns the intended UUID.

```sql
insert into public.store_admins (user_id)
select id from auth.users
where id = '<confirmed-user-uuid>'::uuid and email_confirmed_at is not null
on conflict (user_id) do nothing
returning user_id;
```

The administrator can then sign in at `/admin`. To revoke access, delete that UUID from `public.store_admins`. Supabase project access and store administrator access are managed independently.

Archived products disappear from the storefront. Historical order lines keep their original SKU, name, price and quantity even if a product record is later removed. Product images must use HTTPS URLs and follow [the artwork notes](SOURCES.md).

## Razorpay Test Mode checkout

Set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `SUPABASE_SECRET_KEY`, and `RAZORPAY_WEBHOOK_SECRET` in ignored local configuration. Use the Caltex Razorpay Test Mode credentials and the secret server key for the same Supabase project as the public storefront. These variables are server-only. The payment form receives the public Test Mode key ID when the customer opens Razorpay. The app only accepts key IDs prefixed with `rzp_test_`. Use [Razorpay’s documented test payment details](https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps/#test-integration) to exercise the checkout.

The server quotes from the catalog and holds the requested units for 15 minutes without reducing stock. Closing the Razorpay window leaves the checkout available to resume. To change the bag or delivery details, discard the unpaid checkout from the review screen and start again. Discarding releases the inventory hold and clears the old delivery details. A payment captured after discard, or when stock has already been sold, creates a review record that cannot be fulfilled and leaves stock untouched. Review those records in the order dashboard and handle any refund in Razorpay Test Mode.

The return handler verifies the signature against the stored Razorpay order and checks the payment and order through Razorpay before committing the order and inventory together. Customers can select **Check payment** to recover an interrupted checkout, including for earlier discarded attempts that had a Razorpay order. In Razorpay, the account must capture the payment before the app can record the order.

After the app has a public HTTPS URL, register the Test Mode webhook at `/api/razorpay/webhook`, select `payment.captured` and `order.paid`, and enter the server’s `RAZORPAY_WEBHOOK_SECRET` in Razorpay. The route validates the signature against the original request body and fetches the current provider state before reconciliation. Retry deliveries do not duplicate an order or stock deduction. The webhook stays unregistered during local development. A test key with an IP allowlist must allow the public egress IP of the server calling Razorpay.

## Checks

Run `npm run build`, start the production server with `npm start -- -p 3086`, and run `npm test` in another terminal with Google Chrome installed. The smoke test checks desktop and mobile storefront navigation, checkout access and the anonymous admin gate. Set `GOLDEN_THREAD_TEST_URL` to use a different local port.

Run `supabase db query --file checks/store-access.sql` with the local stack running and the migrations applied. The SQL checks test role restrictions, inventories, order status and history inside a transaction that rolls back all temporary records.

Run `npm run test:checkout` for checkout signatures, provider order parameters and input validation. Run `supabase db query --file checks/checkout-access.sql` on a migrated database for permissions, reservations, replay and late captures. For a local webhook check, sign the exact request body using the local webhook secret and send it to `/api/razorpay/webhook`. Use the Razorpay Test Mode order or payment ID that belongs to the checkout.
