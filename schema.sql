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

-- Tags (20261220): lower case, single spaces, no duplicates, five at most. Cleaned here so every way of writing them agrees.
alter table public.dev_products add column if not exists tags text[] not null default '{}';
create or replace function public.dev_clean_tags()
returns trigger language plpgsql set search_path = public as $$
begin
  select coalesce(array_agg(t.tag order by t.first), '{}') into new.tags from (
    select x.tag, min(x.n) as first from (
      select trim(left(trim(regexp_replace(regexp_replace(lower(coalesce(u.v, '')), '[<>"]', '', 'g'), '[[:space:],]+', ' ', 'g')), 24)) as tag, u.n
      from unnest(new.tags) with ordinality as u(v, n)
    ) x where x.tag <> '' group by x.tag
  ) t;
  if cardinality(new.tags) > 5 then
    raise exception 'A plugin can have at most 5 tags.' using errcode = '23514';
  end if;
  return new;
end;
$$;
drop trigger if exists dev_products_clean_tags on public.dev_products;
create trigger dev_products_clean_tags before insert or update of tags on public.dev_products
  for each row execute function public.dev_clean_tags();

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

-- Bundles, sales, coupons and loyalty points (20261216) ----------------------------------------------------------------------
-- A bundle is a product of its own (kind = 'bundle') that sells 2 to 20 of this shop's plugins at one price. It has no package:
-- a paid bundle order gets one child order and one licence per plugin (dev_complete_bundle), so every plugin installs, updates
-- and refunds with its own key. Its plugins must be this shop's own (managed_by = ''), never another bundle.
alter table public.dev_products add column if not exists kind text not null default 'plugin';
alter table public.dev_products add column if not exists bundle_items uuid[] not null default '{}';
alter table public.dev_products drop constraint if exists dev_products_kind_check;
alter table public.dev_products add constraint dev_products_kind_check check (
  (kind = 'plugin' and cardinality(bundle_items) = 0) or (kind = 'bundle' and cardinality(bundle_items) between 2 and 20));
-- A sale: a lower price, optionally between two moments. The order reads it in SQL (dev_price_now), never from a request.
alter table public.dev_products add column if not exists sale_price numeric(12,2);
alter table public.dev_products add column if not exists sale_starts_at timestamptz;
alter table public.dev_products add column if not exists sale_ends_at timestamptz;
alter table public.dev_products drop constraint if exists dev_products_sale_check;
alter table public.dev_products add constraint dev_products_sale_check check (
  sale_price is null or (sale_price >= 0 and sale_price < price and (sale_starts_at is null or sale_ends_at is null or sale_ends_at > sale_starts_at)));

-- What an order was before its discounts, and what paid it: list_price (the price, or the sale price, when the order opened),
-- discount (the coupon's part), points_used / points_value (loyalty points spent and what they were worth), points_earned (given
-- when it was paid). amount stays what the buyer pays with money. A child of a bundle order carries parent_order_id and amount 0.
alter table public.dev_orders add column if not exists list_price numeric(12,2);
alter table public.dev_orders add column if not exists discount numeric(12,2) not null default 0;
alter table public.dev_orders add column if not exists coupon_id uuid;
alter table public.dev_orders add column if not exists coupon_code text not null default '';
alter table public.dev_orders add column if not exists points_used numeric(12,2) not null default 0;
alter table public.dev_orders add column if not exists points_value numeric(12,2) not null default 0;
alter table public.dev_orders add column if not exists points_earned numeric(12,2) not null default 0;
alter table public.dev_orders add column if not exists parent_order_id uuid references public.dev_orders(id) on delete restrict;
alter table public.dev_orders drop constraint if exists dev_orders_discounts_check;
alter table public.dev_orders add constraint dev_orders_discounts_check
  check (discount >= 0 and points_used >= 0 and points_value >= 0 and points_earned >= 0 and char_length(coupon_code) <= 40);
create index if not exists dev_orders_parent_idx on public.dev_orders(parent_order_id) where parent_order_id is not null;
create index if not exists dev_orders_coupon_idx on public.dev_orders(coupon_id) where coupon_id is not null;

-- The loyalty programme's settings (owner-only, like the rest of dev_settings); the store reads them through dev_loyalty_public().
alter table public.dev_settings add column if not exists loyalty jsonb not null default '{}'::jsonb;
alter table public.dev_settings drop constraint if exists dev_settings_loyalty_check;
alter table public.dev_settings add constraint dev_settings_loyalty_check check (jsonb_typeof(loyalty) = 'object' and pg_column_size(loyalty) < 2000);

-- Coupons. A code is upper case (the server upper-cases what a buyer types). percent: 1-100 % off; fixed: that many dollars off.
-- product_ids empty = every product; min_total compares with the price after a sale; a use counts once its order is paid (or
-- refunded), or while it is pending for less than 24 hours, so an abandoned checkout gives the use back by itself.
create table if not exists public.dev_coupons (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[A-Z0-9][A-Z0-9_-]{2,31}$'),
  kind text not null default 'percent' check (kind in ('percent', 'fixed')),
  amount numeric(12,2) not null check (amount > 0 and amount <= 100000),
  product_ids uuid[] not null default '{}',
  min_total numeric(12,2) not null default 0 check (min_total >= 0),
  max_uses integer check (max_uses is null or max_uses between 1 and 1000000),
  per_user_limit integer not null default 1 check (per_user_limit between 1 and 1000),
  starts_at timestamptz,
  ends_at timestamptz,
  active boolean not null default true,
  note text not null default '' check (char_length(note) <= 300),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (kind <> 'percent' or amount <= 100),
  check (starts_at is null or ends_at is null or ends_at > starts_at),
  check (cardinality(product_ids) <= 200)
);

-- Loyalty points: one balance per buyer and the ledger behind it (every change is a line, and a reference makes each one happen once).
--   earn      points for a paid order (amount paid with money x earn rate)       redeem   points spent on an order
--   release   points back from an order that failed or was abandoned            reverse  a full refund: spent points back, earned ones taken
--   referral  a referred buyer's first paid order                                adjust   the shop owner, with a reason the buyer reads
create table if not exists public.dev_points_accounts (
  user_id uuid primary key references auth.users(id) on delete cascade,
  balance numeric(12,2) not null default 0,
  earned numeric(12,2) not null default 0,
  spent numeric(12,2) not null default 0,
  updated_at timestamptz not null default now()
);
create table if not exists public.dev_points_ledger (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  points numeric(12,2) not null check (points <> 0),
  balance_after numeric(12,2) not null,
  kind text not null check (kind in ('earn', 'redeem', 'release', 'reverse', 'referral', 'adjust')),
  reference text not null default '' check (char_length(reference) <= 120),
  note text not null default '' check (char_length(note) <= 500),
  actor uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists dev_points_ledger_user_idx on public.dev_points_ledger(user_id, created_at desc);
create unique index if not exists dev_points_ledger_once_idx on public.dev_points_ledger(kind, reference) where reference <> '';

-- Referrals: each buyer has a code (8 letters and digits); a new buyer who opens the store with ?ref=CODE and pays for a first order
-- earns the referrer points once. One referrer per buyer, never yourself, never after a buyer already paid for something here.
create table if not exists public.dev_referral_codes (
  user_id uuid primary key references auth.users(id) on delete cascade,
  code text not null unique check (code ~ '^[A-Z2-9]{8}$'),
  created_at timestamptz not null default now()
);
create table if not exists public.dev_referrals (
  referred_id uuid primary key references auth.users(id) on delete cascade,
  referrer_id uuid not null references auth.users(id) on delete cascade,
  code text not null default '',
  status text not null default 'pending' check (status in ('pending', 'credited', 'refused')),
  order_id uuid,
  points numeric(12,2) not null default 0,
  reason text not null default '' check (char_length(reason) <= 300),
  created_at timestamptz not null default now(),
  credited_at timestamptz,
  check (referred_id <> referrer_id)
);
create index if not exists dev_referrals_referrer_idx on public.dev_referrals(referrer_id, created_at desc);

-- None of these is read or written by a browser: the server reads them with the secret key and changes them through the functions below.
alter table public.dev_coupons enable row level security;
alter table public.dev_points_accounts enable row level security;
alter table public.dev_points_ledger enable row level security;
alter table public.dev_referral_codes enable row level security;
alter table public.dev_referrals enable row level security;
revoke all on public.dev_coupons, public.dev_points_accounts, public.dev_points_ledger, public.dev_referral_codes, public.dev_referrals from anon, authenticated;
grant all on public.dev_coupons, public.dev_points_accounts, public.dev_points_ledger, public.dev_referral_codes, public.dev_referrals to service_role;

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

-- A sale price applies while now() is inside its window (either end may be open). Used by the catalogue and by every order.
create or replace function public.dev_price_now(p_price numeric, p_sale numeric, p_starts timestamptz, p_ends timestamptz)
returns numeric language sql stable set search_path = public as $$
  select case when p_sale is not null and p_sale < p_price and (p_starts is null or p_starts <= now()) and (p_ends is null or p_ends > now())
              then p_sale else p_price end;
$$;

-- The public shop window: published products and their current published version, without a storage path. A sale shows its
-- price and end; a bundle (20261216) shows its plugins and what they cost one by one, and only while every one of them is on sale.
create or replace function public.dev_store_catalog()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  return coalesce((
    select jsonb_agg(item order by item ->> 'title') from (
      select jsonb_build_object(
        'id', p.id, 'slug', p.slug, 'title', p.title, 'description', p.description, 'category', p.category, 'kind', 'plugin',
        'price', p.price, 'sale_price', case when public.dev_price_now(p.price, p.sale_price, p.sale_starts_at, p.sale_ends_at) < p.price then public.dev_price_now(p.price, p.sale_price, p.sale_starts_at, p.sale_ends_at) end,
        'sale_ends_at', case when public.dev_price_now(p.price, p.sale_price, p.sale_starts_at, p.sale_ends_at) < p.price then p.sale_ends_at end,
        'license_days', p.license_days, 'version', p.current_version, 'selling_rules', p.selling_rules,
        'changelog', coalesce(v.changelog, ''), 'size', coalesce(v.size, 0), 'updated_at', coalesce(v.created_at, p.updated_at)
      ) as item
      from public.dev_products p
      join public.dev_versions v on v.product_id = p.id and v.version = p.current_version and v.status = 'published'
      where p.status = 'published' and p.managed_by = '' and p.kind = 'plugin'
      union all
      select jsonb_build_object(
        'id', b.id, 'slug', b.slug, 'title', b.title, 'description', b.description, 'category', b.category, 'kind', 'bundle',
        'price', b.price, 'sale_price', case when public.dev_price_now(b.price, b.sale_price, b.sale_starts_at, b.sale_ends_at) < b.price then public.dev_price_now(b.price, b.sale_price, b.sale_starts_at, b.sale_ends_at) end,
        'sale_ends_at', case when public.dev_price_now(b.price, b.sale_price, b.sale_starts_at, b.sale_ends_at) < b.price then b.sale_ends_at end,
        'license_days', b.license_days, 'version', '', 'selling_rules', b.selling_rules, 'changelog', '', 'size', 0, 'updated_at', b.updated_at,
        'items', (select jsonb_agg(jsonb_build_object('id', i.id, 'slug', i.slug, 'title', i.title,
                    'price', public.dev_price_now(i.price, i.sale_price, i.sale_starts_at, i.sale_ends_at)) order by array_position(b.bundle_items, i.id))
                  from public.dev_products i where i.id = any(b.bundle_items)),
        'items_value', (select sum(public.dev_price_now(i.price, i.sale_price, i.sale_starts_at, i.sale_ends_at)) from public.dev_products i where i.id = any(b.bundle_items))
      )
      from public.dev_products b
      where b.status = 'published' and b.managed_by = '' and b.kind = 'bundle'
        and not exists (
          select 1 from unnest(b.bundle_items) as want(id)
          where not exists (
            select 1 from public.dev_products i
            join public.dev_versions v on v.product_id = i.id and v.version = i.current_version and v.status = 'published'
            where i.id = want.id and i.status = 'published' and i.managed_by = '' and i.kind = 'plugin'
          )
        )
    ) rows
  ), '[]'::jsonb);
end;
$$;

-- What one product costs this buyer now: the price (or sale price), a coupon, loyalty points. Writes nothing and never raises for
-- a coupon or points problem (it says why in coupon_error / points_note), so the store can show a live total. service_role only.
--   p_points  the points the buyer wants to spend (null or 0 = none; more than allowed is lowered to the most allowed)
create or replace function public.dev_quote(p_product uuid, p_user uuid, p_coupon text default '', p_points numeric default 0)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_product public.dev_products%rowtype;
  v_loyalty jsonb := public.dev_loyalty();
  v_price numeric;
  v_coupon public.dev_coupons%rowtype;
  v_code text := upper(regexp_replace(coalesce(p_coupon, ''), '\s', '', 'g'));
  v_coupon_error text := '';
  v_discount numeric := 0;
  v_after numeric;
  v_available numeric := 0;
  v_points numeric := 0;
  v_value numeric := 0;
  v_cap numeric;
  v_point_value numeric := (v_loyalty ->> 'point_value')::numeric;
  v_points_note text := '';
  v_amount numeric;
  v_uses integer;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can price an order.' using errcode = '42501';
  end if;
  select * into v_product from public.dev_products where id = p_product and status = 'published' and managed_by = '';
  if v_product.id is null then
    raise exception 'That plugin is not for sale.' using errcode = 'P0002';
  end if;
  v_price := public.dev_price_now(v_product.price, v_product.sale_price, v_product.sale_starts_at, v_product.sale_ends_at);

  if v_code <> '' and v_price > 0 then
    select * into v_coupon from public.dev_coupons where code = v_code;
    if v_coupon.id is null or not v_coupon.active then
      v_coupon_error := 'That coupon code is not valid.';
    elsif v_coupon.starts_at is not null and v_coupon.starts_at > now() then
      v_coupon_error := 'That coupon cannot be used yet.';
    elsif v_coupon.ends_at is not null and v_coupon.ends_at <= now() then
      v_coupon_error := 'That coupon has expired.';
    elsif cardinality(v_coupon.product_ids) > 0 and not (v_product.id = any(v_coupon.product_ids)) then
      v_coupon_error := 'That coupon is not for this plugin.';
    elsif v_price < v_coupon.min_total then
      v_coupon_error := format('That coupon needs an order of at least $%s.', to_char(v_coupon.min_total, 'FM999999990.00'));
    else
      select count(*) into v_uses from public.dev_orders o
       where o.coupon_id = v_coupon.id and o.parent_order_id is null
         and (o.status in ('paid', 'refunded') or (o.status = 'pending' and o.created_at > now() - interval '24 hours'));
      if v_coupon.max_uses is not null and v_uses >= v_coupon.max_uses then
        v_coupon_error := 'That coupon has been used up.';
      else
        select count(*) into v_uses from public.dev_orders o
         where o.coupon_id = v_coupon.id and o.buyer_id = p_user and o.parent_order_id is null
           and (o.status in ('paid', 'refunded') or (o.status = 'pending' and o.created_at > now() - interval '24 hours'));
        if v_uses >= v_coupon.per_user_limit then
          v_coupon_error := 'You have already used that coupon.';
        else
          v_discount := case when v_coupon.kind = 'percent' then round(v_price * v_coupon.amount / 100, 2) else least(v_coupon.amount, v_price) end;
        end if;
      end if;
    end if;
  elsif v_code <> '' then
    v_coupon_error := 'This plugin is free: no coupon is needed.';
  end if;
  v_after := greatest(v_price - v_discount, 0);
  -- Card payments have a minimum (Stripe: $0.50). Less than that left after a coupon is given too: the order becomes free.
  if v_discount > 0 and v_after > 0 and v_after < 0.5 then
    v_discount := v_price;
    v_after := 0;
  end if;

  if (v_loyalty ->> 'enabled')::boolean and p_user is not null then
    select greatest(coalesce(balance, 0), 0) into v_available from public.dev_points_accounts where user_id = p_user;
    v_available := floor(coalesce(v_available, 0));
  end if;
  if coalesce(p_points, 0) > 0 and v_after > 0 then
    if not (v_loyalty ->> 'enabled')::boolean then
      v_points_note := 'This shop does not take points at the moment.';
    elsif v_available <= 0 then
      v_points_note := 'You have no points to spend yet.';
    else
      v_cap := round(v_after * (v_loyalty ->> 'max_percent')::numeric / 100, 2);
      v_points := least(floor(p_points), v_available, floor(v_cap / v_point_value));
      v_value := round(v_points * v_point_value, 2);
      -- Never leave an amount a card cannot pay (between 0 and $0.50): spend fewer points instead.
      if v_after - v_value > 0 and v_after - v_value < 0.5 then
        v_points := greatest(floor((v_after - 0.5) / v_point_value), 0);
        v_value := round(v_points * v_point_value, 2);
      end if;
      if v_points <= 0 then
        v_points := 0;
        v_value := 0;
        v_points_note := 'Points cannot pay for this order: what is left would be below the smallest card payment.';
      end if;
    end if;
  end if;
  v_amount := round(v_after - v_value, 2);
  return jsonb_build_object(
    'product_id', v_product.id, 'title', v_product.title, 'kind', v_product.kind,
    'list_price', v_product.price, 'price', v_price, 'on_sale', v_price < v_product.price,
    'coupon_code', case when v_discount > 0 then v_code else '' end, 'coupon_id', case when v_discount > 0 then v_coupon.id end,
    'coupon_error', v_coupon_error, 'discount', v_discount,
    'points_available', v_available, 'points_used', v_points, 'points_value', v_value, 'points_note', v_points_note,
    'point_value', v_point_value, 'loyalty', (v_loyalty ->> 'enabled')::boolean,
    'amount', v_amount, 'currency', 'usd',
    'points_to_earn', case when (v_loyalty ->> 'enabled')::boolean then floor(v_amount * (v_loyalty ->> 'earn_rate')::numeric) else 0 end
  );
end;
$$;

-- Opens an order at the stored price. service_role only: the browser can ask for a product, never for an amount. A coupon, points
-- and a referral code are applied here (20261216): a bad coupon refuses the order with the reason, points are spent at once (and
-- given back if the order fails or is abandoned), and an order nothing is left to pay for becomes a free order ('free').
drop function if exists public.dev_place_order(uuid, uuid, text);
create or replace function public.dev_place_order(
  p_product uuid, p_user uuid, p_provider text, p_coupon text default '', p_points numeric default 0, p_referral text default ''
)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_product public.dev_products%rowtype;
  v_order public.dev_orders%rowtype;
  v_quote jsonb;
  v_provider text := p_provider;
  v_items uuid[];
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can open an order.' using errcode = '42501';
  end if;
  select * into v_product from public.dev_products where id = p_product and status = 'published' and managed_by = '';
  if v_product.id is null then
    raise exception 'That plugin is not for sale.' using errcode = 'P0002';
  end if;
  if v_product.kind = 'bundle' then
    -- Every plugin in it must be on sale with a live version, or the buyer would pay for a licence with nothing to download.
    if exists (
      select 1 from unnest(v_product.bundle_items) as want(id)
      where not exists (
        select 1 from public.dev_products i
        join public.dev_versions v on v.product_id = i.id and v.version = i.current_version and v.status = 'published'
        where i.id = want.id and i.status = 'published' and i.managed_by = '' and i.kind = 'plugin'
      )
    ) then
      raise exception 'This bundle is not for sale right now: one of its plugins is not available.' using errcode = 'P0002';
    end if;
    select array_agg(want.id) into v_items from unnest(v_product.bundle_items) as want(id)
     where not exists (
       select 1 from public.dev_licenses l where l.product_id = want.id and l.user_id = p_user and l.status = 'active'
         and (l.expires_at is null or l.expires_at > now()));
    if v_items is null then
      raise exception 'You already have a valid licence for every plugin in this bundle.' using errcode = '23505';
    end if;
  else
    if not exists (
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
  end if;
  if v_product.price = 0 and p_provider <> 'free' then
    raise exception 'This plugin is free; claim it instead of paying.' using errcode = '22023';
  end if;
  -- One order at a time per buyer for the points: the balance is read and spent under this lock.
  perform 1 from public.dev_points_accounts where user_id = p_user for update;
  perform public.dev_points_release_stale(p_user);
  v_quote := public.dev_quote(v_product.id, p_user, p_coupon, p_points);
  if coalesce(v_quote ->> 'coupon_error', '') <> '' then
    raise exception '%', v_quote ->> 'coupon_error' using errcode = '22023';
  end if;
  if coalesce(p_points, 0) > 0 and (v_quote ->> 'points_used')::numeric = 0 and (v_quote ->> 'amount')::numeric > 0 then
    raise exception '%', coalesce(nullif(v_quote ->> 'points_note', ''), 'Your points cannot pay for this order.') using errcode = '22023';
  end if;
  if (v_quote ->> 'amount')::numeric = 0 then
    v_provider := 'free';
  -- 'stripe', 'nowpayments', or a gateway a plugin added (its id; the server only passes a gateway this shop has switched on).
  elsif p_provider = 'free' or p_provider !~ '^[a-z][a-z0-9_-]{1,30}$' or p_provider = 'bundle' then
    raise exception 'Choose a payment method.' using errcode = '22023';
  end if;
  insert into public.dev_orders (product_id, buyer_id, provider, amount, currency, list_price, discount, coupon_id, coupon_code, points_used, points_value)
  values (v_product.id, p_user, v_provider, (v_quote ->> 'amount')::numeric, 'usd', (v_quote ->> 'price')::numeric,
          (v_quote ->> 'discount')::numeric, nullif(v_quote ->> 'coupon_id', '')::uuid, coalesce(v_quote ->> 'coupon_code', ''),
          (v_quote ->> 'points_used')::numeric, (v_quote ->> 'points_value')::numeric)
  returning * into v_order;
  if v_order.points_used > 0 then
    perform public.dev_points_post_internal(p_user, -v_order.points_used, 'redeem', v_order.id::text, format('Spent on %s', v_product.title), null, false);
  end if;
  if coalesce(p_referral, '') <> '' then
    perform public.dev_referral_attach_internal(p_user, p_referral);
  end if;
  return jsonb_build_object('order_id', v_order.id, 'amount', v_order.amount, 'currency', v_order.currency,
    'slug', v_product.slug, 'title', v_product.title, 'license_days', v_product.license_days, 'kind', v_product.kind,
    'provider', v_order.provider, 'list_price', v_order.list_price, 'discount', v_order.discount, 'coupon_code', v_order.coupon_code,
    'points_used', v_order.points_used, 'points_value', v_order.points_value);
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
  if exists (select 1 from public.dev_products where id = v_order.product_id and kind = 'bundle') then
    raise exception 'A bundle order is completed with dev_complete_bundle (one licence per plugin).' using errcode = '22023';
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

-- The signed-in buyer's own licences, with the plugin they are for and the order that paid for them (for "Ask for a refund"). A
-- licence from a bundle (20261216) names the bundle and its order: the bundle is what was paid for, so it is what is refunded.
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
      'order_id', coalesce(po.id, o.id), 'order_status', coalesce(po.status, o.status), 'amount', coalesce(po.amount, o.amount),
      'currency', coalesce(po.currency, o.currency), 'provider', coalesce(po.provider, o.provider),
      'refunded_amount', coalesce(po.refunded_amount, o.refunded_amount), 'paid_at', coalesce(po.paid_at, o.paid_at),
      'selling_rules', coalesce(bp.selling_rules, p.selling_rules),
      'bundle', case when bp.id is not null then jsonb_build_object('slug', bp.slug, 'title', bp.title) end,
      'discount', coalesce(po.discount, o.discount), 'coupon_code', coalesce(po.coupon_code, o.coupon_code),
      'points_used', coalesce(po.points_used, o.points_used), 'points_value', coalesce(po.points_value, o.points_value)
    ) order by l.created_at desc)
    from public.dev_licenses l
    join public.dev_products p on p.id = l.product_id
    join public.dev_orders o on o.id = l.order_id
    left join public.dev_orders po on po.id = o.parent_order_id
    left join public.dev_products bp on bp.id = po.product_id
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
  -- A bundle order's plugins (child orders, 20261216) follow it.
  if v_full then
    update public.dev_orders set status = 'refunded', refunded_at = now() where parent_order_id = v_order.id and status = 'paid';
  end if;
  if v_full or v_row.revoke_license then
    update public.dev_licenses set status = 'revoked', revoked_at = now()
     where (order_id = v_order.id or order_id in (select id from public.dev_orders where parent_order_id = v_order.id)) and status <> 'revoked';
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
revoke execute on function public.dev_place_order(uuid, uuid, text, text, numeric, text) from public, anon, authenticated;
revoke execute on function public.dev_quote(uuid, uuid, text, numeric) from public, anon, authenticated;
revoke execute on function public.dev_complete_order(uuid, text, numeric, text, text, text, timestamptz) from public, anon, authenticated;
revoke execute on function public.dev_verify_license(text, text) from public, anon, authenticated;
revoke execute on function public.dev_record_version(jsonb) from public, anon, authenticated;
grant execute on function public.dev_place_order(uuid, uuid, text, text, numeric, text) to service_role;
grant execute on function public.dev_quote(uuid, uuid, text, numeric) to service_role;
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
-- The tags last sent with the listing (comma separated), so changed tags are sent by themselves (20261220).
alter table public.dev_listings add column if not exists sent_tags text not null default '';
-- The listing's icon and banner, picked from this site's Media library, and what was last sent ("icon banner"), so a change is sent by itself (20261220).
alter table public.dev_products add column if not exists icon_url text not null default '';
alter table public.dev_products add column if not exists banner_url text not null default '';
alter table public.dev_listings add column if not exists sent_images text not null default '';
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

-- Bundles, coupons and loyalty points: functions (20261216) ------------------------------------------------------------------

drop trigger if exists dev_coupons_touch on public.dev_coupons;
create trigger dev_coupons_touch before update on public.dev_coupons for each row execute function public.dev_touch();

-- The loyalty settings with their defaults, every value bounded. Off until the owner switches it on.
--   earn_rate        points per dollar paid with money (1 = one point per $1)        point_value   dollars one point is worth
--   max_percent      most of an order (after a coupon) points may pay               referral_points  points for the referrer of a new buyer
create or replace function public.dev_loyalty()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v jsonb;
  num numeric;
begin
  select coalesce(loyalty, '{}'::jsonb) into v from public.dev_settings where id;
  v := coalesce(v, '{}'::jsonb);
  return jsonb_build_object(
    'enabled', coalesce((v ->> 'enabled')::boolean, false),
    'earn_rate', case when coalesce(v ->> 'earn_rate', '') ~ '^[0-9]{1,4}(\.[0-9]{1,2})?$' then least((v ->> 'earn_rate')::numeric, 1000) else 1 end,
    'point_value', case when coalesce(v ->> 'point_value', '') ~ '^[0-9]{1,4}(\.[0-9]{1,4})?$' and (v ->> 'point_value')::numeric > 0 then least((v ->> 'point_value')::numeric, 1000) else 0.01 end,
    'max_percent', case when coalesce(v ->> 'max_percent', '') ~ '^[0-9]{1,3}$' then least(greatest((v ->> 'max_percent')::integer, 1), 100) else 50 end,
    'referral_enabled', coalesce((v ->> 'referral_enabled')::boolean, false),
    'referral_points', case when coalesce(v ->> 'referral_points', '') ~ '^[0-9]{1,6}$' then (v ->> 'referral_points')::integer else 500 end
  );
end;
$$;

-- What the store may show anyone: whether points are on and what they are worth. No balances.
create or replace function public.dev_loyalty_public()
returns jsonb language sql stable security definer set search_path = public as $$
  select public.dev_loyalty();
$$;

-- One change to a buyer's points, once per (kind, reference). Never called by a role: only by the functions in this file.
create or replace function public.dev_points_post_internal(
  p_user uuid, p_points numeric, p_kind text, p_reference text default '', p_note text default '', p_actor uuid default null, p_allow_negative boolean default false
)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_points numeric := round(coalesce(p_points, 0), 2);
  v_balance numeric;
  v_row public.dev_points_ledger%rowtype;
begin
  if v_points = 0 or p_user is null then
    return jsonb_build_object('skipped', true);
  end if;
  if coalesce(p_reference, '') <> '' then
    select * into v_row from public.dev_points_ledger where kind = p_kind and reference = p_reference;
    if v_row.id is not null then
      return to_jsonb(v_row) || jsonb_build_object('repeat', true);
    end if;
  end if;
  insert into public.dev_points_accounts (user_id) values (p_user) on conflict (user_id) do nothing;
  select balance into v_balance from public.dev_points_accounts where user_id = p_user for update;
  if v_balance + v_points < 0 and not p_allow_negative then
    raise exception 'Not enough points: % available.', floor(v_balance) using errcode = '22023';
  end if;
  update public.dev_points_accounts
     set balance = balance + v_points,
         earned = earned + case when p_kind in ('earn', 'referral') or (p_kind = 'adjust' and v_points > 0) then v_points else 0 end,
         spent = spent + case when p_kind = 'redeem' then -v_points when p_kind = 'release' then -v_points else 0 end,
         updated_at = now()
   where user_id = p_user
  returning balance into v_balance;
  insert into public.dev_points_ledger (user_id, points, balance_after, kind, reference, note, actor)
  values (p_user, v_points, v_balance, p_kind, left(coalesce(p_reference, ''), 120), left(coalesce(p_note, ''), 500), p_actor)
  returning * into v_row;
  return to_jsonb(v_row) || jsonb_build_object('repeat', false);
end;
$$;

-- The owner grants or takes points (a reason of 3+ characters, shown to the buyer). p_nonce makes a double click one change.
create or replace function public.dev_points_adjust(p_user uuid, p_points numeric, p_note text, p_actor uuid, p_nonce text default '')
returns jsonb language plpgsql volatile security definer set search_path = public as $$
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can change points.' using errcode = '42501';
  end if;
  if length(trim(coalesce(p_note, ''))) < 3 then
    raise exception 'Say why the points change: the buyer reads it.' using errcode = '22023';
  end if;
  if coalesce(p_points, 0) = 0 or abs(p_points) > 1000000 then
    raise exception 'Enter the points to add, or a negative number to take away.' using errcode = '22023';
  end if;
  return public.dev_points_post_internal(p_user, round(p_points), 'adjust',
    case when coalesce(p_nonce, '') ~ '^[A-Za-z0-9-]{8,64}$' then 'adjust:' || p_nonce else '' end, trim(p_note), p_actor, false);
end;
$$;

-- Points spent on an order nobody finished (pending for 48 hours) go back. The order stays as it is: if it is paid after all,
-- the trigger spends them again.
create or replace function public.dev_points_release_stale(p_user uuid)
returns integer language plpgsql volatile security definer set search_path = public as $$
declare
  v_order record;
  v_count integer := 0;
begin
  for v_order in
    select o.id, o.buyer_id, o.points_used from public.dev_orders o
     where o.buyer_id = p_user and o.status = 'pending' and o.points_used > 0 and o.created_at < now() - interval '48 hours'
       and not exists (select 1 from public.dev_points_ledger l where l.kind = 'release' and l.reference = o.id::text)
  loop
    perform public.dev_points_post_internal(v_order.buyer_id, v_order.points_used, 'release', v_order.id::text, 'The order was not finished.', null, false);
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

-- A buyer's referral code, made on first use (8 characters without look-alikes such as 0/O and 1/I).
create or replace function public.dev_referral_code(p_user uuid)
returns text language plpgsql volatile security definer set search_path = public as $$
declare
  v_code text;
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_bytes bytea;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can read referral codes.' using errcode = '42501';
  end if;
  select code into v_code from public.dev_referral_codes where user_id = p_user;
  if v_code is not null then
    return v_code;
  end if;
  for attempt in 1..8 loop
    v_bytes := decode(replace(gen_random_uuid()::text, '-', ''), 'hex'); -- gen_random_uuid() is in pg_catalog (gen_random_bytes() is not reachable with search_path = public on Supabase).
    v_code := '';
    for i in 0..7 loop
      v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, i) % 32) + 1, 1);
    end loop;
    begin
      insert into public.dev_referral_codes (user_id, code) values (p_user, v_code);
      return v_code;
    exception when unique_violation then
      select code into v_code from public.dev_referral_codes where user_id = p_user;
      if v_code is not null then
        return v_code;
      end if;
    end;
  end loop;
  raise exception 'A referral code could not be made. Try again.' using errcode = '40001';
end;
$$;

-- Records who referred a buyer, at their order. Quiet on any problem: a referral never stops a sale.
create or replace function public.dev_referral_attach_internal(p_user uuid, p_code text)
returns text language plpgsql volatile security definer set search_path = public as $$
declare
  v_code text := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  v_referrer uuid;
begin
  if not (public.dev_loyalty() ->> 'referral_enabled')::boolean or v_code !~ '^[A-Z2-9]{8}$' then
    return 'off';
  end if;
  select user_id into v_referrer from public.dev_referral_codes where code = v_code;
  if v_referrer is null or v_referrer = p_user then
    return 'unknown';
  end if;
  -- Only a new buyer: nothing paid in this shop before.
  if exists (select 1 from public.dev_orders where buyer_id = p_user and status in ('paid', 'refunded') and amount > 0) then
    return 'existing_buyer';
  end if;
  insert into public.dev_referrals (referred_id, referrer_id, code) values (p_user, v_referrer, v_code) on conflict (referred_id) do nothing;
  return 'pending';
end;
$$;

-- Points follow an order's status: earned when it is paid with money (and the referrer's points on a referred buyer's first paid
-- order), given back when it fails, and on a full refund the spent points return and the earned ones are taken back.
create or replace function public.dev_orders_loyalty()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_loyalty jsonb;
  v_earn numeric;
  v_ref public.dev_referrals%rowtype;
begin
  if new.status is not distinct from old.status or new.parent_order_id is not null then
    return null;
  end if;
  if new.status = 'failed' and new.points_used > 0 then
    perform public.dev_points_post_internal(new.buyer_id, new.points_used, 'release', new.id::text, 'The payment did not go through.', null, false);
  elsif new.status = 'paid' and old.status = 'pending' then
    -- Released while it waited (abandoned for 48 hours), then paid after all: spent again, even below zero.
    if new.points_used > 0 and exists (select 1 from public.dev_points_ledger where kind = 'release' and reference = new.id::text) then
      perform public.dev_points_post_internal(new.buyer_id, -new.points_used, 'redeem', 'again:' || new.id, 'Spent on an order paid late.', null, true);
    end if;
    v_loyalty := public.dev_loyalty();
    if (v_loyalty ->> 'enabled')::boolean and new.amount > 0 then
      v_earn := floor(new.amount * (v_loyalty ->> 'earn_rate')::numeric);
      if v_earn > 0 then
        perform public.dev_points_post_internal(new.buyer_id, v_earn, 'earn', new.id::text, 'Earned with an order.', null, false);
        update public.dev_orders set points_earned = v_earn where id = new.id;
      end if;
    end if;
    if new.amount > 0 then
      select * into v_ref from public.dev_referrals where referred_id = new.buyer_id and status = 'pending' for update;
      if v_ref.referred_id is not null then
        if (v_loyalty ->> 'referral_enabled')::boolean and (v_loyalty ->> 'referral_points')::numeric > 0 then
          perform public.dev_points_post_internal(v_ref.referrer_id, (v_loyalty ->> 'referral_points')::numeric, 'referral', v_ref.referred_id::text,
            'A buyer you referred made their first order.', null, false);
          update public.dev_referrals set status = 'credited', order_id = new.id, points = (v_loyalty ->> 'referral_points')::numeric, credited_at = now()
           where referred_id = v_ref.referred_id;
        else
          update public.dev_referrals set status = 'refused', order_id = new.id, reason = 'Referrals earned no points when the order was paid.', credited_at = now()
           where referred_id = v_ref.referred_id;
        end if;
      end if;
    end if;
  elsif new.status = 'refunded' and old.status = 'paid' then
    if new.points_used > 0 then
      perform public.dev_points_post_internal(new.buyer_id, new.points_used, 'reverse', 'return:' || new.id, 'Points spent on a refunded order.', null, false);
    end if;
    if new.points_earned > 0 then
      perform public.dev_points_post_internal(new.buyer_id, -new.points_earned, 'reverse', 'unearn:' || new.id, 'Points earned with a refunded order.', null, true);
    end if;
  end if;
  return null;
end;
$$;
drop trigger if exists dev_orders_loyalty on public.dev_orders;
create trigger dev_orders_loyalty after update of status on public.dev_orders for each row execute function public.dev_orders_loyalty();

-- Marks a bundle order paid and records one child order and one licence per plugin in it, once. service_role only, after the
-- provider confirmed the payment (or for a free order). p_licenses: [{ product_id, serial, key, expires }] for exactly the bundle's
-- plugins, keys signed by the server. A repeated call returns the licences already made (repeat: true) and mints nothing.
create or replace function public.dev_complete_bundle(p_order uuid, p_provider_ref text, p_amount numeric, p_currency text, p_licenses jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_order public.dev_orders%rowtype;
  v_bundle public.dev_products%rowtype;
  v_entry jsonb;
  v_child uuid;
  v_wanted uuid[];
  v_given uuid[];
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can complete an order.' using errcode = '42501';
  end if;
  select * into v_order from public.dev_orders where id = p_order for update;
  if v_order.id is null then
    raise exception 'Order not found.' using errcode = 'P0002';
  end if;
  select * into v_bundle from public.dev_products where id = v_order.product_id;
  if v_bundle.kind <> 'bundle' then
    raise exception 'That order is not for a bundle.' using errcode = '22023';
  end if;
  if v_order.status = 'paid' and exists (select 1 from public.dev_orders where parent_order_id = v_order.id) then
    return jsonb_build_object('repeat', true, 'bundle', true, 'licenses', public.dev_bundle_licenses(v_order.id));
  end if;
  if v_order.status <> 'pending' then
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
  select array_agg(id order by id) into v_wanted from unnest(v_bundle.bundle_items) as id;
  select array_agg((value ->> 'product_id')::uuid order by (value ->> 'product_id')::uuid) into v_given
    from jsonb_array_elements(coalesce(p_licenses, '[]'::jsonb));
  if v_given is distinct from v_wanted then
    raise exception 'A licence is needed for each plugin in the bundle, once.' using errcode = '22023';
  end if;
  update public.dev_orders set status = 'paid', paid_at = now(), provider_ref = coalesce(p_provider_ref, '') where id = v_order.id;
  for v_entry in select value from jsonb_array_elements(p_licenses) loop
    if coalesce(v_entry ->> 'key', '') = '' or coalesce(v_entry ->> 'serial', '') = '' then
      raise exception 'A licence key is required.' using errcode = '22023';
    end if;
    insert into public.dev_orders (product_id, buyer_id, provider, amount, currency, status, paid_at, parent_order_id, list_price, platform_ref)
    values ((v_entry ->> 'product_id')::uuid, v_order.buyer_id, 'bundle', 0, v_order.currency, 'paid', now(), v_order.id, 0, v_order.platform_ref)
    returning id into v_child;
    insert into public.dev_licenses (product_id, order_id, user_id, license_key, serial, expires_at)
    values ((v_entry ->> 'product_id')::uuid, v_child, v_order.buyer_id, v_entry ->> 'key', v_entry ->> 'serial', nullif(v_entry ->> 'expires', '')::timestamptz);
  end loop;
  return jsonb_build_object('repeat', false, 'bundle', true, 'licenses', public.dev_bundle_licenses(v_order.id));
end;
$$;

-- The licences a bundle order made (for the completion answer).
create or replace function public.dev_bundle_licenses(p_order uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('order_id', o.id, 'product_id', o.product_id, 'slug', p.slug, 'license_id', l.id, 'license_key', l.license_key) order by p.slug), '[]'::jsonb)
  from public.dev_orders o
  join public.dev_products p on p.id = o.product_id
  join public.dev_licenses l on l.order_id = o.id
  where o.parent_order_id = p_order;
$$;

-- A buyer's points: balance, the last 50 changes, their referral code and how their referrals went. service_role only (the server
-- passes the signed-in account).
create or replace function public.dev_points_summary(p_user uuid)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_account public.dev_points_accounts%rowtype;
  v_loyalty jsonb := public.dev_loyalty();
begin
  if auth.role() <> 'service_role' then
    raise exception 'Only the server can read points.' using errcode = '42501';
  end if;
  perform public.dev_points_release_stale(p_user);
  select * into v_account from public.dev_points_accounts where user_id = p_user;
  return jsonb_build_object(
    'settings', v_loyalty,
    'balance', coalesce(v_account.balance, 0), 'earned', coalesce(v_account.earned, 0), 'spent', coalesce(v_account.spent, 0),
    'worth', round(greatest(coalesce(v_account.balance, 0), 0) * (v_loyalty ->> 'point_value')::numeric, 2),
    'ledger', coalesce((select jsonb_agg(jsonb_build_object('points', l.points, 'balance_after', l.balance_after, 'kind', l.kind, 'note', l.note, 'created_at', l.created_at) order by l.created_at desc)
                        from (select * from public.dev_points_ledger where user_id = p_user order by created_at desc limit 50) l), '[]'::jsonb),
    'referral', case when (v_loyalty ->> 'referral_enabled')::boolean then jsonb_build_object(
      'code', public.dev_referral_code(p_user),
      'pending', (select count(*) from public.dev_referrals where referrer_id = p_user and status = 'pending'),
      'credited', (select count(*) from public.dev_referrals where referrer_id = p_user and status = 'credited')
    ) else null end
  );
end;
$$;

revoke execute on function public.dev_loyalty() from public, anon, authenticated;
revoke execute on function public.dev_points_post_internal(uuid, numeric, text, text, text, uuid, boolean) from public, anon, authenticated, service_role;
revoke execute on function public.dev_points_release_stale(uuid) from public, anon, authenticated, service_role;
revoke execute on function public.dev_referral_attach_internal(uuid, text) from public, anon, authenticated, service_role;
revoke execute on function public.dev_orders_loyalty() from public, anon, authenticated;
revoke execute on function public.dev_bundle_licenses(uuid) from public, anon, authenticated;
revoke execute on function public.dev_points_adjust(uuid, numeric, text, uuid, text) from public, anon, authenticated;
revoke execute on function public.dev_referral_code(uuid) from public, anon, authenticated;
revoke execute on function public.dev_complete_bundle(uuid, text, numeric, text, jsonb) from public, anon, authenticated;
revoke execute on function public.dev_points_summary(uuid) from public, anon, authenticated;
grant execute on function public.dev_loyalty() to service_role;
grant execute on function public.dev_points_adjust(uuid, numeric, text, uuid, text) to service_role;
grant execute on function public.dev_referral_code(uuid) to service_role;
grant execute on function public.dev_complete_bundle(uuid, text, numeric, text, jsonb) to service_role;
grant execute on function public.dev_points_summary(uuid) to service_role;
grant execute on function public.dev_bundle_licenses(uuid) to service_role;
-- Public on purpose: whether the shop takes points and what one is worth (no balances).
grant execute on function public.dev_loyalty_public() to anon, authenticated, service_role;
grant execute on function public.dev_price_now(numeric, numeric, timestamptz, timestamptz) to anon, authenticated, service_role;

-- A bundle sent to the React-WP marketplace: which plugins it held when it was last sent (comma list of slugs).
alter table public.dev_listings add column if not exists sent_items text not null default '';

notify pgrst, 'reload schema';
