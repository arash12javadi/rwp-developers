-- rwp-developers uninstall.
-- Run only when an administrator asks to wipe the developer shop's data. Drops only what schema.sql creates.
-- Deliberately keeps: the packages uploaded to Supabase Storage (bucket rwp-developer-packages): delete that bucket
-- in the Supabase dashboard if you want the files gone. Nothing outside these tables and functions is touched.

drop trigger if exists dev_orders_loyalty on public.dev_orders;
drop table if exists public.dev_referrals cascade;
drop table if exists public.dev_referral_codes cascade;
drop table if exists public.dev_points_ledger cascade;
drop table if exists public.dev_points_accounts cascade;
drop table if exists public.dev_coupons cascade;
drop table if exists public.dev_listings cascade;
drop table if exists public.dev_refunds cascade;
drop table if exists public.dev_licenses cascade;
drop table if exists public.dev_orders cascade;
drop table if exists public.dev_versions cascade;
drop table if exists public.dev_products cascade;
drop table if exists public.dev_settings cascade;
drop table if exists public.dev_secrets cascade;

drop function if exists public.dev_store_catalog();
drop function if exists public.dev_place_order(uuid, uuid, text);
drop function if exists public.dev_place_order(uuid, uuid, text, text, numeric, text);
drop function if exists public.dev_quote(uuid, uuid, text, numeric);
drop function if exists public.dev_price_now(numeric, numeric, timestamptz, timestamptz);
drop function if exists public.dev_loyalty();
drop function if exists public.dev_loyalty_public();
drop function if exists public.dev_points_post_internal(uuid, numeric, text, text, text, uuid, boolean);
drop function if exists public.dev_points_adjust(uuid, numeric, text, uuid, text);
drop function if exists public.dev_points_release_stale(uuid);
drop function if exists public.dev_points_summary(uuid);
drop function if exists public.dev_referral_code(uuid);
drop function if exists public.dev_referral_attach_internal(uuid, text);
drop function if exists public.dev_orders_loyalty();
drop function if exists public.dev_complete_bundle(uuid, text, numeric, text, jsonb);
drop function if exists public.dev_bundle_licenses(uuid);
drop function if exists public.dev_complete_order(uuid, text, numeric, text, text, text, timestamptz);
drop function if exists public.dev_verify_license(text, text);
drop function if exists public.dev_my_licenses();
drop function if exists public.dev_record_version(jsonb);
drop function if exists public.dev_refund_open(uuid, uuid, text, numeric);
drop function if exists public.dev_refund_cancel(uuid, uuid);
drop function if exists public.dev_refund_decide(uuid, uuid, boolean, text, boolean);
drop function if exists public.dev_refund_undo(uuid, uuid);
drop function if exists public.dev_refund_issue(uuid, uuid, numeric, text, boolean);
drop function if exists public.dev_refund_claim(uuid);
drop function if exists public.dev_refund_release(uuid, text);
drop function if exists public.dev_refund_settle(uuid, text, text, uuid);
drop function if exists public.dev_refund_from_gateway(text, text, numeric, uuid);
drop function if exists public.dev_touch();
drop function if exists public.dev_licenses_revoked_at();

-- Tags (20261220): the trigger goes with its table.
drop function if exists public.dev_clean_tags() cascade;
