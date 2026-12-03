-- rwp-developers database schema.
-- Installed on activation (POST /api/admin/plugins/install-schema), never by supabase/schema.sql. Safe to re-run:
-- tables are "if not exists", functions are "or replace", policies and triggers are dropped by name first.
-- Requires the core schema (auth.users, public.profiles, public.user_has_cap).
--
-- This is a developer's OWN shop: their products, their packages, their orders and their licence keys live in
-- their own Supabase project, and nothing here refers to the react-wp.com marketplace.

create table if not exists public.dev_products (
  id uuid primary key default gen_random_uuid(),
  -- The plugin id: what manifest.json says and what a licence key is issued for.
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  title text not null check (length(title) between 1 and 120),
  description text not null default '' check (length(description) <= 4000),
  category text not null default 'utility',
  -- Always USD. A price of 0 is a free plugin; the amount an order charges is read from here, never from a request.
  price numeric(12,2) not null default 0 check (price >= 0 and price <= 100000),
  -- null = a licence never expires; otherwise a licence lasts this many days from the payment.
  license_days integer check (license_days is null or license_days between 1 and 3650),
  status text not null default 'draft' check (status in ('draft', 'published', 'archived')),
  current_version text not null default '',
  -- Set when the plugin is published from a GitHub release (see server/sourceFlow.mjs of the marketplace).
  source_repo text not null default '',
  source_repo_id text not null default '',
  source_checked_at timestamptz,
  source_last_tag text not null default '',
  source_error text not null default '',
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists dev_products_source_repo_idx on public.dev_products (lower(source_repo)) where source_repo <> '';
create index if not exists dev_products_status_idx on public.dev_products(status);

-- Selling rules (20261203): the terms the developer sells a plugin under, as one JSON object (see lib/sellingRules.mjs for the shape:
-- refund mode and days, support, updates, contact, terms link, note). Empty = the standard 28 days the shop always gave. The refund
-- window in dev_refund_open is the one rule the database enforces; the rest are promises shown to buyers on the shop and on the marketplace card.
alter table public.dev_products add column if not exists selling_rules jsonb not null default '{}'::jsonb;
alter table public.dev_products drop constraint if exists dev_products_selling_rules_check;
alter table public.dev_products add constraint dev_products_selling_rules_check
  check (jsonb_typeof(selling_rules) = 'object' and pg_column_size(selling_rules) < 4000);

-- One row per uploaded version. The package itself is a private object in Storage (`storage_path`); only the
-- server ever reads it, and only for a buyer whose licence verifies.
create table if not exists public.dev_versions (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.dev_products(id) on delete cascade,
  version text not null check (length(version) between 1 and 40),
  storage_path text not null,
  sha256 text not null default '',
  size bigint not null default 0,
  changelog text not null default '' check (length(changelog) <= 8000),
  vet_report jsonb not null default '{}'::jsonb,
  -- held = stored but not offered (the scan found something the developer has not accepted yet).
  status text not null default 'published' check (status in ('published', 'held', 'withdrawn')),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (product_id, version)
);
create index if not exists dev_versions_product_idx on public.dev_versions(product_id, created_at desc);

-- Two ways to publish, one rule for which one rules: a plugin's live version is the newest published version of its preferred source
-- (`release_source`: the latest GitHub release, the default, or an uploaded ZIP). Until the preferred source has a published version of its
-- own, the other source's is offered, so a shop window is never empty because of the preference.
alter table public.dev_products add column if not exists release_source text not null default 'github';
alter table public.dev_products drop constraint if exists dev_products_release_source_check;
alter table public.dev_products add constraint dev_products_release_source_check check (release_source in ('github', 'zip'));
-- A plugin for sale is read from a private repository, with its own read-only token (sealed in dev_secrets, never in this table).
alter table public.dev_products add column if not exists source_private boolean not null default false;
-- A plugin the site owner publishes in the react-wp.com marketplace (rwp-plugin-marketplace, when it is installed on the same project) is
-- mirrored here so the owner sees every plugin in one list. The marketplace rules: a mirrored row (`managed_by = 'marketplace'`) is rewritten
-- from the marketplace on every sync, cannot be edited, uploaded to or deleted here, and is never sold by this shop (the marketplace sells it).
alter table public.dev_products add column if not exists managed_by text not null default '';
alter table public.dev_products drop constraint if exists dev_products_managed_by_check;
alter table public.dev_products add constraint dev_products_managed_by_check check (managed_by in ('', 'marketplace'));
alter table public.dev_products add column if not exists marketplace_plugin_id uuid;
-- Where a version came from, derived so it cannot disagree with its report: the release reader records `source` in the scan report, an upload does not.
alter table public.dev_versions add column if not exists source text generated always as (case when vet_report -> 'source' is not null then 'github' else 'zip' end) stored;

create table if not exists public.dev_orders (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.dev_products(id) on delete restrict,
  buyer_id uuid not null references auth.users(id) on delete restrict,
  provider text not null check (provider in ('stripe', 'nowpayments', 'free')),
  amount numeric(12,2) not null check (amount >= 0),
  currency text not null default 'usd',
  status text not null default 'pending' check (status in ('pending', 'paid', 'failed', 'refunded')),
  provider_ref text not null default '',
  created_at timestamptz not null default now(),
  paid_at timestamptz
);
-- How much of a paid order was given back. Written only by dev_refund_settle; a fully refunded order is `refunded`.
alter table public.dev_orders add column if not exists refunded_amount numeric(12,2) not null default 0;
alter table public.dev_orders add column if not exists refunded_at timestamptz;
-- Payment gateways a plugin adds (server/payments/registry.mjs) are recorded under their own id (20261125).
alter table public.dev_orders drop constraint if exists dev_orders_provider_check;
alter table public.dev_orders add constraint dev_orders_provider_check check (provider = 'free' or provider ~ '^[a-z][a-z0-9_-]{1,30}$');
create index if not exists dev_orders_buyer_idx on public.dev_orders(buyer_id, created_at desc);
create index if not exists dev_orders_product_idx on public.dev_orders(product_id);
-- A provider's payment id can complete one order only.
create unique index if not exists dev_orders_provider_ref_idx on public.dev_orders(provider, provider_ref) where provider_ref <> '';

create table if not exists public.dev_licenses (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.dev_products(id) on delete restrict,
  order_id uuid not null unique references public.dev_orders(id) on delete restrict,
  user_id uuid not null references auth.users(id) on delete restrict,
  license_key text not null unique,
  serial text not null unique,
  status text not null default 'active' check (status in ('active', 'revoked')),
  expires_at timestamptz,
  -- The site the key is bound to: set by the first successful verify, then fixed (one licence, one site).
  domain text,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
create index if not exists dev_licenses_user_idx on public.dev_licenses(user_id);
create index if not exists dev_licenses_product_idx on public.dev_licenses(product_id);

-- Non-secret settings. One row. Which providers are on, test or live, and the public half of the licence key.
create table if not exists public.dev_settings (
  id boolean primary key default true check (id),
  payments jsonb not null default '{}'::jsonb,
  license_public_key text not null default '',
  updated_at timestamptz not null default now()
);
insert into public.dev_settings (id) values (true) on conflict (id) do nothing;

-- Secrets (Stripe and NOWPayments keys, the licence private key), each sealed with RWP_SECRET_BOX_KEY before it is
-- written. RLS is on and NO policy exists: only the server's secret key reaches this table, never a browser.
create table if not exists public.dev_secrets (
  name text primary key check (name ~ '^[a-z0-9_]{1,64}$'),
  value text not null,
  updated_at timestamptz not null default now()
);
-- A payment gateway a plugin adds stores each field as gw:<gateway id>:<field> (server/secrets.mjs GATEWAY_SECRET, 20261125).
-- The first rule allowed neither ':' nor '-', so saving PayPal, Mollie or GoCardless failed with HTTP 400 (fixed 20261126).
alter table public.dev_secrets drop constraint if exists dev_secrets_name_check;
alter table public.dev_secrets add constraint dev_secrets_name_check
  check (name ~ '^[a-z0-9_]{1,64}$' or name ~ '^gw:[a-z][a-z0-9_-]{1,30}:[a-z][a-z0-9_]{1,40}$');

create or replace function public.dev_touch()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists dev_products_touch on public.dev_products;
create trigger dev_products_touch before update on public.dev_products
  for each row execute function public.dev_touch();
drop trigger if exists dev_settings_touch on public.dev_settings;
create trigger dev_settings_touch before update on public.dev_settings
  for each row execute function public.dev_touch();

alter table public.dev_products enable row level security;
alter table public.dev_versions enable row level security;
alter table public.dev_orders enable row level security;
alter table public.dev_licenses enable row level security;
alter table public.dev_settings enable row level security;
alter table public.dev_secrets enable row level security;

drop policy if exists "Public reads published products" on public.dev_products;
create policy "Public reads published products"
  on public.dev_products for select to anon, authenticated
  using (status = 'published' and managed_by = '');

drop policy if exists "Owners manage developer products" on public.dev_products;
create policy "Owners manage developer products"
  on public.dev_products for all to authenticated
  using (public.user_has_cap('manage_options'))
  with check (public.user_has_cap('manage_options'));

-- Versions hold storage paths, so only the owner reads them directly; the store reads through dev_store_catalog().
drop policy if exists "Owners manage developer versions" on public.dev_versions;
create policy "Owners manage developer versions"
  on public.dev_versions for all to authenticated
  using (public.user_has_cap('manage_options'))
  with check (public.user_has_cap('manage_options'));

drop policy if exists "Buyers read own orders" on public.dev_orders;
create policy "Buyers read own orders"
  on public.dev_orders for select to authenticated
  using (buyer_id = auth.uid());

drop policy if exists "Owners read developer orders" on public.dev_orders;
create policy "Owners read developer orders"
  on public.dev_orders for select to authenticated
  using (public.user_has_cap('manage_options'));

drop policy if exists "Buyers read own licenses" on public.dev_licenses;
create policy "Buyers read own licenses"
  on public.dev_licenses for select to authenticated
  using (user_id = auth.uid());

drop policy if exists "Owners manage developer licenses" on public.dev_licenses;
create policy "Owners manage developer licenses"
  on public.dev_licenses for all to authenticated
  using (public.user_has_cap('manage_options'))
  with check (public.user_has_cap('manage_options'));

drop policy if exists "Owners manage developer settings" on public.dev_settings;
create policy "Owners manage developer settings"
  on public.dev_settings for all to authenticated
  using (public.user_has_cap('manage_options'))
  with check (public.user_has_cap('manage_options'));

-- The public shop window: published products and their current published version, without a storage path.
create or replace function public.dev_store_catalog()
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', p.id, 'slug', p.slug, 'title', p.title, 'description', p.description, 'category', p.category,
    'price', p.price, 'license_days', p.license_days, 'version', p.current_version, 'selling_rules', p.selling_rules,
    'changelog', coalesce(v.changelog, ''), 'size', coalesce(v.size, 0), 'updated_at', coalesce(v.created_at, p.updated_at)
  ) order by p.title), '[]'::jsonb)
  from public.dev_products p
  join public.dev_versions v on v.product_id = p.id and v.version = p.current_version and v.status = 'published'
  where p.status = 'published' and p.managed_by = '';
$$;

-- Opens an order at the stored price. service_role only: the browser can ask for a product, never for an amount.
create or replace function public.dev_place_order(p_product uuid, p_user uuid, p_provider text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_product public.dev_products%rowtype;
  v_order public.dev_orders%rowtype;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can open an order.' using errcode = '42501';
  end if;
  select * into v_product from public.dev_products where id = p_product and status = 'published' and managed_by = '';
  if v_product.id is null or not exists (
    select 1 from public.dev_versions v where v.product_id = v_product.id and v.version = v_product.current_version and v.status = 'published'
  ) then
    raise exception 'That plugin is not for sale.' using errcode = 'P0002';
  end if;
  if exists (
    select 1 from public.dev_licenses l
    where l.product_id = v_product.id and l.user_id = p_user and l.status = 'active'
      and (l.expires_at is null or l.expires_at > now())
  ) then
    raise exception 'You already have a valid licence for this plugin.' using errcode = '23505';
  end if;
  if v_product.price = 0 and p_provider <> 'free' then
    raise exception 'This plugin is free; claim it instead of paying.' using errcode = '22023';
  end if;
  -- 'stripe', 'nowpayments', or a gateway a plugin added (its id; the server only passes a gateway this shop has switched on).
  if v_product.price > 0 and (p_provider = 'free' or p_provider !~ '^[a-z][a-z0-9_-]{1,30}$') then
    raise exception 'Choose a payment method.' using errcode = '22023';
  end if;
  insert into public.dev_orders (product_id, buyer_id, provider, amount, currency)
  values (v_product.id, p_user, p_provider, v_product.price, 'usd')
  returning * into v_order;
  return jsonb_build_object('order_id', v_order.id, 'amount', v_order.amount, 'currency', v_order.currency,
    'slug', v_product.slug, 'title', v_product.title, 'license_days', v_product.license_days);
end;
$$;

-- Marks an order paid and records its licence, once. service_role only: the server calls it after the provider
-- itself has confirmed the payment. A second call for the same order returns the same licence, so a repeated
-- webhook never mints a second key. The amount the provider reports must cover the stored amount.
create or replace function public.dev_complete_order(
  p_order uuid, p_provider_ref text, p_amount numeric, p_currency text,
  p_serial text, p_key text, p_expires timestamptz
)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_order public.dev_orders%rowtype;
  v_license public.dev_licenses%rowtype;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can complete an order.' using errcode = '42501';
  end if;
  select * into v_order from public.dev_orders where id = p_order for update;
  if v_order.id is null then
    raise exception 'Order not found.' using errcode = 'P0002';
  end if;
  select * into v_license from public.dev_licenses where order_id = v_order.id;
  if v_license.id is not null then
    return jsonb_build_object('license_id', v_license.id, 'license_key', v_license.license_key, 'repeat', true);
  end if;
  if v_order.status not in ('pending') then
    raise exception 'This order is % and cannot be completed.', v_order.status using errcode = '22023';
  end if;
  if v_order.provider <> 'free' then
    if coalesce(p_provider_ref, '') = '' then
      raise exception 'The provider did not name the payment.' using errcode = '22023';
    end if;
    if lower(coalesce(p_currency, '')) <> v_order.currency or coalesce(p_amount, 0) < v_order.amount then
      raise exception 'The payment (% %) does not cover the order (% %).', p_amount, p_currency, v_order.amount, v_order.currency using errcode = '22023';
    end if;
  end if;
  if coalesce(p_key, '') = '' or coalesce(p_serial, '') = '' then
    raise exception 'A licence key is required.' using errcode = '22023';
  end if;
  update public.dev_orders
     set status = 'paid', paid_at = now(), provider_ref = coalesce(p_provider_ref, '')
   where id = v_order.id;
  insert into public.dev_licenses (product_id, order_id, user_id, license_key, serial, expires_at)
  values (v_order.product_id, v_order.id, v_order.buyer_id, p_key, p_serial, p_expires)
  returning * into v_license;
  return jsonb_build_object('license_id', v_license.id, 'license_key', v_license.license_key, 'repeat', false);
end;
$$;

-- Checks a licence key for a site and binds it to that site the first time. service_role only: the public route
-- verifies the signature first, then asks here whether the key is still good. Answers { valid:false, reason } rather
-- than raising, so a wrong key and a revoked one read the same way to a caller.
create or replace function public.dev_verify_license(p_key text, p_domain text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_license public.dev_licenses%rowtype;
  v_product public.dev_products%rowtype;
  v_domain text := nullif(lower(trim(coalesce(p_domain, ''))), '');
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can verify a licence.' using errcode = '42501';
  end if;
  select * into v_license from public.dev_licenses where license_key = p_key for update;
  if v_license.id is null then
    return jsonb_build_object('valid', false, 'reason', 'unknown_key');
  end if;
  select * into v_product from public.dev_products where id = v_license.product_id;
  if v_license.status <> 'active' then
    return jsonb_build_object('valid', false, 'reason', 'revoked');
  end if;
  if v_license.expires_at is not null and v_license.expires_at <= now() then
    return jsonb_build_object('valid', false, 'reason', 'expired', 'expires_at', v_license.expires_at);
  end if;
  if v_domain is not null then
    if v_license.domain is null then
      update public.dev_licenses set domain = v_domain where id = v_license.id;
      v_license.domain := v_domain;
    elsif v_license.domain <> v_domain then
      return jsonb_build_object('valid', false, 'reason', 'other_site');
    end if;
  end if;
  return jsonb_build_object('valid', true, 'reason', 'ok', 'plugin', v_product.slug, 'version', v_product.current_version,
    'expires_at', v_license.expires_at, 'domain', v_license.domain, 'license_id', v_license.id);
end;
$$;

-- The signed-in buyer's own licences, with the plugin they are for and the order that paid for them (for "Ask for a refund").
create or replace function public.dev_my_licenses()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null then
    raise exception 'Sign in to see your licences.' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', l.id, 'plugin', p.slug, 'title', p.title, 'license_key', l.license_key, 'status', l.status,
      'expires_at', l.expires_at, 'domain', l.domain, 'version', p.current_version, 'created_at', l.created_at,
      'order_id', o.id, 'order_status', o.status, 'amount', o.amount, 'currency', o.currency, 'provider', o.provider,
      'refunded_amount', o.refunded_amount, 'paid_at', o.paid_at, 'selling_rules', p.selling_rules
    ) order by l.created_at desc)
    from public.dev_licenses l
    join public.dev_products p on p.id = l.product_id
    join public.dev_orders o on o.id = l.order_id
    where l.user_id = auth.uid()
  ), '[]'::jsonb);
end;
$$;

-- Refunds -----------------------------------------------------------------------------------------------------------------------
-- This shop's owner is the seller, so a buyer asks the owner, and the owner's answer is final:
--   requested -> approved (owner) | declined (owner, final) | cancelled (buyer withdrew)
--   approved  -> processing (the server claimed it for the Stripe call) -> refunded, or back to approved with the error
--   approved  -> refunded (the owner records money returned by hand: a NOWPayments/crypto payment has no refund API)
-- The owner can also refund any paid order directly, and a refund made in the Stripe dashboard is recorded from the webhook.
-- A full refund revokes the order's licence; a partial one only when the owner asks. Every function is service_role only: the server
-- checks the session (buyer) or manage_options (owner) and passes the account in.
create table if not exists public.dev_refunds (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.dev_orders(id) on delete restrict,
  buyer_id uuid references auth.users(id) on delete set null,
  amount numeric(12,2) not null check (amount > 0),
  currency text not null default 'usd',
  reason text not null default '' check (length(reason) <= 2000),
  owner_note text not null default '' check (length(owner_note) <= 2000),
  status text not null default 'requested' check (status in ('requested', 'declined', 'approved', 'processing', 'refunded', 'cancelled')),
  origin text not null default 'buyer' check (origin in ('buyer', 'owner', 'gateway')),
  revoke_license boolean not null default false,
  gateway_refund_id text,
  payout_reference text not null default '' check (length(payout_reference) <= 300),
  error text not null default '',
  decided_by uuid references auth.users(id) on delete set null,
  decided_at timestamptz,
  refunded_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists dev_refunds_buyer_idx on public.dev_refunds(buyer_id, created_at desc);
create index if not exists dev_refunds_status_idx on public.dev_refunds(status);
create unique index if not exists dev_refunds_open_uniq on public.dev_refunds(order_id) where status in ('requested', 'approved', 'processing');
create unique index if not exists dev_refunds_gateway_uniq on public.dev_refunds(gateway_refund_id) where gateway_refund_id is not null;
alter table public.dev_refunds enable row level security;
drop trigger if exists dev_refunds_touch on public.dev_refunds;
create trigger dev_refunds_touch before update on public.dev_refunds for each row execute function public.dev_touch();

-- The buyer asks for a refund of one of their own paid orders. `p_amount` null = everything not refunded yet.
-- 28 days of no-questions refunds (20261128): a buyer's request within 28 days of the payment is approved at once (`automatic`) and
-- sent through the order's gateway by the server; the shop cannot decline it or take the approval back. After that the shop decides.
alter table public.dev_refunds add column if not exists automatic boolean not null default false;

create or replace function public.dev_refund_open(p_order uuid, p_buyer uuid, p_reason text, p_amount numeric default null)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_order public.dev_orders%rowtype;
  v_left numeric;
  v_amount numeric;
  v_row public.dev_refunds%rowtype;
  v_auto boolean;
  v_rules jsonb;
  v_mode text;
  v_days integer;
  v_inside boolean;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can open a refund request.' using errcode = '42501';
  end if;
  select * into v_order from public.dev_orders where id = p_order for update;
  if v_order.id is null or v_order.buyer_id is distinct from p_buyer then
    raise exception 'That order is not yours.' using errcode = 'P0002';
  end if;
  if v_order.status <> 'paid' or v_order.amount <= 0 then
    raise exception 'Only a paid order can be refunded.' using errcode = '22023';
  end if;
  -- The developer's own refund rule for this plugin (default: automatic within 28 days).
  select coalesce(p.selling_rules, '{}'::jsonb) into v_rules from public.dev_products p where p.id = v_order.product_id;
  v_rules := coalesce(v_rules, '{}'::jsonb);
  v_mode := case when v_rules ->> 'refund' in ('automatic', 'review', 'none') then v_rules ->> 'refund' else 'automatic' end;
  v_days := case when coalesce(v_rules ->> 'refund_days', '') ~ '^[0-9]{1,3}$' then least(greatest((v_rules ->> 'refund_days')::integer, 1), 365) else 28 end;
  if v_mode = 'none' then
    raise exception 'The seller sells this plugin without refunds. If something is wrong with it, write to the seller.' using errcode = '22023';
  end if;
  v_inside := now() - coalesce(v_order.paid_at, v_order.created_at) <= make_interval(days => v_days);
  if v_mode = 'review' and not v_inside then
    raise exception 'The refund period of % days has passed, so this plugin can no longer be refunded on request.', v_days using errcode = '22023';
  end if;
  v_auto := v_mode = 'automatic' and v_inside;
  if not v_auto and length(trim(coalesce(p_reason, ''))) < 10 then
    raise exception 'Tell the shop why you want a refund (at least a sentence).' using errcode = '22023';
  end if;
  v_left := v_order.amount - v_order.refunded_amount;
  v_amount := coalesce(p_amount, v_left);
  if v_amount <= 0 or v_amount > v_left + 0.001 then
    raise exception 'The refund must be more than 0 and at most % %.', round(v_left, 2), upper(v_order.currency) using errcode = '22023';
  end if;
  if exists (select 1 from public.dev_refunds where order_id = v_order.id and status in ('requested', 'approved', 'processing')) then
    raise exception 'There is already an open refund request for this order.' using errcode = '23505';
  end if;
  -- Inside an automatic window an earlier "no" does not count: the refund is guaranteed.
  if not v_auto and exists (select 1 from public.dev_refunds where order_id = v_order.id and status = 'declined') then
    raise exception 'The shop already decided that this order is not refunded.' using errcode = '22023';
  end if;
  if (select count(*) from public.dev_refunds where order_id = v_order.id and origin = 'buyer') >= 5 then
    raise exception 'This order has been asked about too many times. Contact the shop instead.' using errcode = '22023';
  end if;
  insert into public.dev_refunds (order_id, buyer_id, amount, currency, reason, origin, status, automatic, owner_note, decided_at)
  values (v_order.id, v_order.buyer_id, round(v_amount, 2), v_order.currency, left(trim(coalesce(p_reason, '')), 2000), 'buyer',
          case when v_auto then 'approved' else 'requested' end, v_auto,
          case when v_auto then format('Refunded automatically: asked within %s days of the purchase.', v_days) else '' end,
          case when v_auto then now() else null end)
  returning * into v_row;
  return to_jsonb(v_row);
end;
$$;

create or replace function public.dev_refund_cancel(p_refund uuid, p_buyer uuid)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_row public.dev_refunds%rowtype;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can change a refund request.' using errcode = '42501';
  end if;
  update public.dev_refunds set status = 'cancelled'
   where id = p_refund and buyer_id = p_buyer and status = 'requested'
  returning * into v_row;
  if v_row.id is null then
    raise exception 'That request is not yours, or it can no longer be withdrawn.' using errcode = '22023';
  end if;
  return to_jsonb(v_row);
end;
$$;

-- The owner's answer to a buyer's request. "No" is final. `p_revoke` only matters for a partial refund.
create or replace function public.dev_refund_decide(p_refund uuid, p_actor uuid, p_approve boolean, p_note text default '', p_revoke boolean default false)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_row public.dev_refunds%rowtype;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can decide a refund request.' using errcode = '42501';
  end if;
  update public.dev_refunds
     set status = case when p_approve then 'approved' else 'declined' end,
         owner_note = left(coalesce(trim(p_note), ''), 2000), revoke_license = coalesce(p_revoke, false),
         decided_by = p_actor, decided_at = now(), error = ''
   where id = p_refund and status = 'requested'
  returning * into v_row;
  if v_row.id is null then
    raise exception 'That request is not waiting for an answer.' using errcode = '22023';
  end if;
  return to_jsonb(v_row);
end;
$$;

-- The owner takes back an approval before any money moved (20261128): a buyer's request goes back to waiting for an answer (so it
-- can be declined with a reason, or approved again), the owner's own refund is cancelled. Not while it is being sent, and never
-- once a gateway refund id was recorded.
create or replace function public.dev_refund_undo(p_refund uuid, p_actor uuid)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_row public.dev_refunds%rowtype;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can change a refund.' using errcode = '42501';
  end if;
  update public.dev_refunds
     set status = case when origin = 'buyer' then 'requested' else 'cancelled' end,
         owner_note = case when origin = 'buyer' then '' else owner_note end,
         decided_by = case when origin = 'buyer' then null else p_actor end,
         decided_at = case when origin = 'buyer' then null else now() end,
         revoke_license = false,
         error = ''
   where id = p_refund and status = 'approved' and gateway_refund_id is null and not automatic
  returning * into v_row;
  if v_row.id is null then
    raise exception 'Only an approved refund that was not sent yet, and was not an automatic refund within 28 days, can be cancelled.' using errcode = '22023';
  end if;
  return to_jsonb(v_row);
end;
$$;

-- The owner refunds a paid order without being asked; an open request on it is answered instead of a second one being opened.
create or replace function public.dev_refund_issue(p_order uuid, p_actor uuid, p_amount numeric, p_note text, p_revoke boolean default false)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_order public.dev_orders%rowtype;
  v_left numeric;
  v_amount numeric;
  v_row public.dev_refunds%rowtype;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can issue a refund.' using errcode = '42501';
  end if;
  select * into v_order from public.dev_orders where id = p_order for update;
  if v_order.id is null then
    raise exception 'That order does not exist.' using errcode = 'P0002';
  end if;
  if v_order.status <> 'paid' or v_order.amount <= 0 then
    raise exception 'Only a paid order can be refunded.' using errcode = '22023';
  end if;
  v_left := v_order.amount - v_order.refunded_amount;
  v_amount := coalesce(p_amount, v_left);
  if v_amount <= 0 or v_amount > v_left + 0.001 then
    raise exception 'The refund must be more than 0 and at most % %.', round(v_left, 2), upper(v_order.currency) using errcode = '22023';
  end if;
  select * into v_row from public.dev_refunds where order_id = v_order.id and status in ('requested', 'approved', 'processing') for update;
  if v_row.id is not null then
    if v_row.status = 'processing' then
      raise exception 'A refund for this order is being sent right now.' using errcode = '22023';
    end if;
    update public.dev_refunds
       set status = 'approved', amount = round(v_amount, 2), owner_note = left(coalesce(trim(p_note), ''), 2000),
           revoke_license = coalesce(p_revoke, false), decided_by = p_actor, decided_at = now(), error = ''
     where id = v_row.id
    returning * into v_row;
    return to_jsonb(v_row);
  end if;
  insert into public.dev_refunds (order_id, buyer_id, amount, currency, owner_note, status, origin, revoke_license, decided_by, decided_at)
  values (v_order.id, v_order.buyer_id, round(v_amount, 2), v_order.currency, left(coalesce(trim(p_note), ''), 2000),
          'approved', 'owner', coalesce(p_revoke, false), p_actor, now())
  returning * into v_row;
  return to_jsonb(v_row);
end;
$$;

-- Claims an approved refund for the Stripe call, so it is never sent twice. Returns what the call needs.
create or replace function public.dev_refund_claim(p_refund uuid)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_row public.dev_refunds%rowtype;
  v_order public.dev_orders%rowtype;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can send a refund.' using errcode = '42501';
  end if;
  update public.dev_refunds set status = 'processing', error = '' where id = p_refund and status = 'approved' returning * into v_row;
  if v_row.id is null then
    raise exception 'That refund is not approved, or it is already being sent.' using errcode = '22023';
  end if;
  select * into v_order from public.dev_orders where id = v_row.order_id;
  if v_order.status <> 'paid' or v_row.amount > v_order.amount - v_order.refunded_amount + 0.001 then
    update public.dev_refunds set status = 'approved', error = 'The order has less left to refund than this asks for.' where id = v_row.id;
    raise exception 'The order has less left to refund than this asks for.' using errcode = '22023';
  end if;
  return to_jsonb(v_row) || jsonb_build_object('provider', v_order.provider, 'provider_ref', v_order.provider_ref);
end;
$$;

create or replace function public.dev_refund_release(p_refund uuid, p_error text)
returns void language sql volatile security definer set search_path = public as $$
  update public.dev_refunds set status = 'approved', error = left(coalesce(p_error, ''), 1000) where id = p_refund and status = 'processing';
$$;

-- The money is back: records it on the order and revokes the licence on a full refund (or when the decision asked for it).
-- From `processing` (the provider confirmed) or `approved` (the owner returned it by hand, with a reference). Idempotent.
create or replace function public.dev_refund_settle(p_refund uuid, p_gateway_refund_id text default null, p_payout_reference text default '', p_actor uuid default null)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_row public.dev_refunds%rowtype;
  v_order public.dev_orders%rowtype;
  v_refunded numeric;
  v_full boolean;
  v_revoked boolean := false;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can record a refund.' using errcode = '42501';
  end if;
  select * into v_row from public.dev_refunds where id = p_refund for update;
  if v_row.id is null then
    raise exception 'That refund does not exist.' using errcode = 'P0002';
  end if;
  if v_row.status = 'refunded' then
    return to_jsonb(v_row) || jsonb_build_object('repeat', true);
  end if;
  if v_row.status not in ('processing', 'approved') then
    raise exception 'This refund is % and cannot be recorded as paid.', v_row.status using errcode = '22023';
  end if;
  if v_row.status = 'approved' and nullif(trim(coalesce(p_gateway_refund_id, '')), '') is null and length(trim(coalesce(p_payout_reference, ''))) < 3 then
    raise exception 'Say how the money was returned (a transaction hash or a short note).' using errcode = '22023';
  end if;
  select * into v_order from public.dev_orders where id = v_row.order_id for update;
  v_refunded := v_order.refunded_amount + v_row.amount;
  if v_refunded > v_order.amount + 0.001 then
    raise exception 'This would refund more than the order was for.' using errcode = '22023';
  end if;
  v_full := v_refunded >= v_order.amount - 0.001;
  update public.dev_orders
     set refunded_amount = least(v_refunded, amount), refunded_at = now(), status = case when v_full then 'refunded' else status end
   where id = v_order.id;
  if v_full or v_row.revoke_license then
    update public.dev_licenses set status = 'revoked', revoked_at = now() where order_id = v_order.id and status <> 'revoked';
    v_revoked := found;
  end if;
  update public.dev_refunds
     set status = 'refunded', refunded_at = now(), error = '',
         gateway_refund_id = coalesce(nullif(trim(coalesce(p_gateway_refund_id, '')), ''), gateway_refund_id),
         payout_reference = case when trim(coalesce(p_payout_reference, '')) <> '' then left(trim(p_payout_reference), 300) else payout_reference end,
         decided_by = coalesce(decided_by, p_actor)
   where id = v_row.id
  returning * into v_row;
  return to_jsonb(v_row) || jsonb_build_object('repeat', false, 'full', v_full, 'license_revoked', v_revoked);
end;
$$;

-- A refund Stripe reports. Our own carries its refund id in the metadata and settles that refund; one made in the Stripe dashboard is
-- recorded as a new, already refunded row. A refund id already recorded changes nothing.
create or replace function public.dev_refund_from_gateway(p_provider_ref text, p_gateway_refund_id text, p_amount numeric, p_refund uuid default null)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_order public.dev_orders%rowtype;
  v_row public.dev_refunds%rowtype;
  v_left numeric;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can record a refund.' using errcode = '42501';
  end if;
  if nullif(trim(coalesce(p_gateway_refund_id, '')), '') is null then
    raise exception 'The provider did not name the refund.' using errcode = '22023';
  end if;
  if exists (select 1 from public.dev_refunds where gateway_refund_id = p_gateway_refund_id) then
    return jsonb_build_object('recorded', false, 'skipped', 'already recorded');
  end if;
  if p_refund is not null then
    select * into v_row from public.dev_refunds where id = p_refund and status in ('processing', 'approved');
    if v_row.id is not null then
      return public.dev_refund_settle(v_row.id, p_gateway_refund_id, '', null) || jsonb_build_object('recorded', true);
    end if;
  end if;
  select * into v_order from public.dev_orders where provider = 'stripe' and provider_ref = p_provider_ref and provider_ref <> '' for update;
  if v_order.id is null then
    return jsonb_build_object('recorded', false, 'skipped', 'no order with that payment');
  end if;
  if exists (select 1 from public.dev_refunds where order_id = v_order.id and status = 'processing') then
    return jsonb_build_object('recorded', false, 'skipped', 'a refund for this order is being recorded by the server');
  end if;
  if v_order.status <> 'paid' or coalesce(p_amount, 0) <= 0 then
    return jsonb_build_object('recorded', false, 'skipped', 'the order is ' || v_order.status);
  end if;
  v_left := v_order.amount - v_order.refunded_amount;
  select * into v_row from public.dev_refunds where order_id = v_order.id and status in ('requested', 'approved') for update;
  if v_row.id is not null then
    update public.dev_refunds set status = 'approved', amount = round(least(p_amount, v_left), 2), decided_at = coalesce(decided_at, now())
     where id = v_row.id returning * into v_row;
  else
    insert into public.dev_refunds (order_id, buyer_id, amount, currency, reason, status, origin, decided_at)
    values (v_order.id, v_order.buyer_id, round(least(p_amount, v_left), 2), v_order.currency, 'Refunded in the Stripe dashboard.', 'approved', 'gateway', now())
    returning * into v_row;
  end if;
  return public.dev_refund_settle(v_row.id, p_gateway_refund_id, '', null) || jsonb_build_object('recorded', true);
end;
$$;

-- Records an uploaded version and, when asked, makes it the one the store offers. service_role only: the server has
-- already scanned the package and stored the object.
create or replace function public.dev_record_version(p jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_product public.dev_products%rowtype;
  v_version text := trim(coalesce(p->>'version', ''));
  v_status text := coalesce(p->>'status', 'published');
  v_current boolean := coalesce((p->>'make_current')::boolean, false);
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can record a version.' using errcode = '42501';
  end if;
  if v_status not in ('published', 'held', 'withdrawn') then
    raise exception 'Invalid version status.' using errcode = '22023';
  end if;
  select * into v_product from public.dev_products where id = (p->>'product_id')::uuid;
  if v_product.id is null then
    raise exception 'Plugin not found.' using errcode = 'P0002';
  end if;
  insert into public.dev_versions (product_id, version, storage_path, sha256, size, changelog, vet_report, status, created_by)
  values (v_product.id, v_version, p->>'storage_path', coalesce(p->>'sha256', ''), coalesce((p->>'size')::bigint, 0),
          left(coalesce(p->>'changelog', ''), 8000), coalesce(p->'vet_report', '{}'::jsonb), v_status, nullif(p->>'created_by', '')::uuid)
  on conflict (product_id, version) do update
    set storage_path = excluded.storage_path, sha256 = excluded.sha256, size = excluded.size,
        changelog = excluded.changelog, vet_report = excluded.vet_report, status = excluded.status, created_at = now()
    where public.dev_versions.status <> 'published' or v_product.current_version is distinct from excluded.version;
  if v_current and v_status = 'published' then
    update public.dev_products set current_version = v_version where id = v_product.id;
  end if;
  return jsonb_build_object('product_id', v_product.id, 'version', v_version, 'status', v_status, 'current', v_current and v_status = 'published');
end;
$$;

revoke execute on function public.dev_touch() from public, anon, authenticated;
revoke execute on function public.dev_place_order(uuid, uuid, text) from public, anon, authenticated;
revoke execute on function public.dev_complete_order(uuid, text, numeric, text, text, text, timestamptz) from public, anon, authenticated;
revoke execute on function public.dev_verify_license(text, text) from public, anon, authenticated;
revoke execute on function public.dev_record_version(jsonb) from public, anon, authenticated;
grant execute on function public.dev_place_order(uuid, uuid, text) to service_role;
grant execute on function public.dev_complete_order(uuid, text, numeric, text, text, text, timestamptz) to service_role;
grant execute on function public.dev_verify_license(text, text) to service_role;
grant execute on function public.dev_record_version(jsonb) to service_role;
revoke execute on function public.dev_refund_open(uuid, uuid, text, numeric) from public, anon, authenticated;
revoke execute on function public.dev_refund_cancel(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.dev_refund_decide(uuid, uuid, boolean, text, boolean) from public, anon, authenticated;
revoke execute on function public.dev_refund_undo(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.dev_refund_issue(uuid, uuid, numeric, text, boolean) from public, anon, authenticated;
revoke execute on function public.dev_refund_claim(uuid) from public, anon, authenticated;
revoke execute on function public.dev_refund_release(uuid, text) from public, anon, authenticated;
revoke execute on function public.dev_refund_settle(uuid, text, text, uuid) from public, anon, authenticated;
revoke execute on function public.dev_refund_from_gateway(text, text, numeric, uuid) from public, anon, authenticated;
grant execute on function public.dev_refund_open(uuid, uuid, text, numeric) to service_role;
grant execute on function public.dev_refund_cancel(uuid, uuid) to service_role;
grant execute on function public.dev_refund_decide(uuid, uuid, boolean, text, boolean) to service_role;
grant execute on function public.dev_refund_undo(uuid, uuid) to service_role;
grant execute on function public.dev_refund_issue(uuid, uuid, numeric, text, boolean) to service_role;
grant execute on function public.dev_refund_claim(uuid) to service_role;
grant execute on function public.dev_refund_release(uuid, text) to service_role;
grant execute on function public.dev_refund_settle(uuid, text, text, uuid) to service_role;
grant execute on function public.dev_refund_from_gateway(text, text, numeric, uuid) to service_role;
-- Refund rows are read through the server (the buyer's own, the owner's list); no browser role reads or writes them.
revoke all on public.dev_refunds from anon, authenticated;
grant all on public.dev_refunds to service_role;
-- The shop window is public on purpose (it returns published products only, never a storage path).
grant execute on function public.dev_store_catalog() to anon, authenticated;
-- A buyer's own licences need a session; an anonymous caller gets nothing, not even the function.
revoke execute on function public.dev_my_licenses() from public, anon;
grant execute on function public.dev_my_licenses() to authenticated;

revoke all on public.dev_secrets from anon, authenticated;
grant all on public.dev_secrets to service_role;
-- The server reads and writes these with the secret key. Newer Supabase projects no longer hand
-- service_role table privileges by default, so grant them explicitly (else: "permission denied for table").
grant all on public.dev_settings to service_role;
grant all on public.dev_products to service_role;
grant all on public.dev_versions to service_role;
grant all on public.dev_orders to service_role;
grant all on public.dev_licenses to service_role;
revoke all on public.dev_orders from anon;
revoke insert, update, delete on public.dev_orders from authenticated;
revoke all on public.dev_licenses from anon;
revoke insert, update, delete on public.dev_licenses from authenticated;
-- An owner may revoke a licence or release its domain, nothing else.
grant update (status, revoked_at, domain) on public.dev_licenses to authenticated;
revoke all on public.dev_versions from anon;
revoke all on public.dev_settings from anon;

-- Listing on the React-WP marketplace (20261125): a plugin of this shop the owner sent to react-wp.com, over the account link
-- (server/listing.mjs). One row per product. Owner-only: `dev_products` is publicly readable for plugins on sale, so what
-- react-wp.com answered (review status, scan notes, errors) is kept here instead.
--   requested      true while new versions and price changes are sent automatically; false after "Stop sending updates"
--   sent_version   the last version whose package react-wp.com received; sent_price the price it was last told
--   status         react-wp.com's listing status (pending, approved, rejected, unlisted, deprecated), '' before the first answer
create table if not exists public.dev_listings (
  product_id uuid primary key references public.dev_products(id) on delete cascade,
  requested boolean not null default false,
  sent_version text not null default '',
  sent_price numeric(10,2),
  status text not null default '',
  message text not null default '',
  error text not null default '',
  plugin_id uuid,
  sent_at timestamptz,
  checked_at timestamptz,
  updated_at timestamptz not null default now()
);
-- How many buyer complaints about the listing are open on react-wp.com (a count only; the marketplace owner reads them).
alter table public.dev_listings add column if not exists open_complaints integer not null default 0;
-- The public GitHub repository last sent with the listing (owner/name), so react-wp.com can follow its releases itself (20261126).
alter table public.dev_listings add column if not exists sent_repo text not null default '';
-- Whether react-wp.com holds this shop's consent to hand its stored copy to buyers if the shop stops answering (20261130).
-- Given once from "Send to React-WP Marketplace" and never taken back there; this column only mirrors react-wp.com's answer.
alter table public.dev_listings add column if not exists backup_consent boolean not null default false;
-- The selling rules last sent with the listing (canonical text, lib/sellingRules.mjs), so a changed rule is sent by itself (20261203).
alter table public.dev_listings add column if not exists sent_rules text not null default '';
alter table public.dev_listings enable row level security;
drop policy if exists "Owners read developer listings" on public.dev_listings;
create policy "Owners read developer listings"
  on public.dev_listings for select to authenticated
  using (public.user_has_cap('manage_options'));
revoke all on public.dev_listings from anon;
revoke insert, update, delete on public.dev_listings from authenticated;
grant all on public.dev_listings to service_role;

-- 20261127: the order's link to the buyer's react-wp.com account, revocation details, and protected deliveries.
--   platform_ref          the one-time buyer reference react-wp.com put in the checkout address (`?rwp_ref=`), kept until the sale
--                         is reported; the purchase then shows under the buyer's My purchases on react-wp.com
--   platform_reported_at  when react-wp.com accepted the report; platform_error the last refusal, retried from the admin status
alter table public.dev_orders add column if not exists platform_ref text not null default '';
alter table public.dev_orders drop constraint if exists dev_orders_platform_ref_check;
alter table public.dev_orders add constraint dev_orders_platform_ref_check check (char_length(platform_ref) <= 100 and platform_ref ~ '^[A-Za-z0-9_-]*$');
alter table public.dev_orders add column if not exists platform_reported_at timestamptz;
alter table public.dev_orders add column if not exists platform_error text not null default '';
-- 20261128: a buyer's refund request declined here is reported to react-wp.com (reportStoreDecline), where the buyer can ask the
-- marketplace owner to rule. platform_reported_at: told (or refused for good); platform_error: the last refusal, retried otherwise.
alter table public.dev_refunds add column if not exists platform_reported_at timestamptz;
alter table public.dev_refunds add column if not exists platform_error text not null default '';
-- Why a licence was revoked (refund, abuse) and whether react-wp.com was told; the signed list at GET store/revoked is the record.
alter table public.dev_licenses add column if not exists revoke_reason text not null default '';
alter table public.dev_licenses drop constraint if exists dev_licenses_revoke_reason_check;
alter table public.dev_licenses add constraint dev_licenses_revoke_reason_check check (char_length(revoke_reason) <= 300);
alter table public.dev_licenses add column if not exists platform_revoked_at timestamptz;
-- A revoked licence always has its moment.
create or replace function public.dev_licenses_revoked_at()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'revoked' and new.revoked_at is null then new.revoked_at := now(); end if;
  return new;
end;
$$;
revoke execute on function public.dev_licenses_revoked_at() from public, anon, authenticated;
drop trigger if exists dev_licenses_revoked_at on public.dev_licenses;
create trigger dev_licenses_revoked_at before update of status on public.dev_licenses
  for each row execute function public.dev_licenses_revoked_at();
create index if not exists dev_licenses_revoked_idx on public.dev_licenses(status) where status = 'revoked';

notify pgrst, 'reload schema';
