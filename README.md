# Che’s Tindahan backend

## Local setup

1. Install Node.js 20 or newer.
2. Set the Supabase project URL, service role key, and frontend origin in `.env`.
3. Run `npm ci`, then `npm start`.

The service role key has full database access. Keep it on the backend host, out of source control, browser variables, and support messages. Production frontend origins must use HTTPS and be listed exactly in `CORS_ORIGINS`.

## Database setup

The API expects its Supabase schema, row policies, and database functions to be installed before use. This checkout includes incremental business-expense, product-image, category, product sale-mode, bundle-checkout, and Utang/Lista migrations, but not the complete core schema, so a new database cannot be initialized from this repository alone. Apply the migrations in order to the existing core schema. Migration `008_add_utang_customers.sql` adds customer credit accounts, partial-payment ledger entries, payment methods, and custom-price checkout lines. Migration `010_archive_paid_utang_customers.sql` adds safe removal of fully paid customers while preserving their sales history. Migration `011_add_jsonb_object_length_helper.sql` fixes Utang checkout validation on PostgreSQL. Migration `012_record_sale_item_costs.sql` saves each item’s cost when it is sold so later cost changes do not alter past profit; apply it before deploying a backend that reads `sale_item_costs`. Migration `013_voids_offline_expiry_pins.sql` adds voided sales, sales made without internet, product expiry dates, and staff PINs; apply it before deploying a backend that has `src/pins.js`. An older backend keeps working after it is applied. Migration `014_cash_movements_and_utang_payments.sql` adds cash taken from or added to the drawer, and one Utang payment that covers the oldest sales first; apply it before deploying a backend that has `src/cashDays.js`.
