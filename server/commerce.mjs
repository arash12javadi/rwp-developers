/**
 * Coupons, loyalty points and referrals of the developer's own shop (20261216).
 *
 * The money rules live in SQL (schema.sql: dev_quote, dev_place_order, the dev_orders_loyalty trigger): an order's price, coupon and
 * points are worked out there, under a lock, from what is stored, never from what a browser sends. This file is the owner's screens
 * (coupons, the programme's settings, balances, adjustments) and the buyer's own points. Every function checks who is asking first.
 *
 *   - Coupons: percent or fixed, for every product or some, a minimum, a total and a per-buyer limit, a start and an end.
 *   - Points: off until the owner switches them on. Earned on money paid (earn rate per dollar), worth `point_value` dollars each,
 *     spent at checkout up to `max_percent` of an order. Given back when an order fails, is abandoned or is fully refunded.
 *   - Referrals: each buyer has a code; a new buyer who comes with it and pays for a first order earns the referrer points once.
 */
import { HttpError, insert, remove, rpc, select, update } from './supabase.mjs';

const enc = encodeURIComponent;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;
const COUPON_COLUMNS = 'id,code,kind,amount,product_ids,min_total,max_uses,per_user_limit,starts_at,ends_at,active,note,created_at,updated_at';

const momentFrom = (value, what) => {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const time = Date.parse(String(value));
  if (!Number.isFinite(time)) throw new HttpError(400, `${what} is not a date and time.`);
  return new Date(time).toISOString();
};
const money = (value, what, { min = 0, max = 100000 } = {}) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) throw new HttpError(400, `${what} must be between ${min} and ${max}.`);
  return Math.round(number * 100) / 100;
};
const wholeOrNull = (value, what, max) => {
  if (value === null || value === undefined || String(value).trim() === '' || Number(value) === 0) return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > max) throw new HttpError(400, `${what} must be a whole number from 1 to ${max}, or empty for no limit.`);
  return number;
};

/** A coupon from the owner's form, checked. Throws a sentence the owner can act on. */
export function couponFromForm(body = {}) {
  const code = String(body.code || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!CODE.test(code)) throw new HttpError(400, 'A coupon code is 3 to 32 letters, digits, hyphens or underscores (for example SPRING25).');
  const kind = body.kind === 'fixed' ? 'fixed' : 'percent';
  const amount = kind === 'percent' ? money(body.amount, 'The percentage', { min: 1, max: 100 }) : money(body.amount, 'The amount off', { min: 0.01 });
  const products = Array.isArray(body.product_ids) ? [...new Set(body.product_ids.map((id) => String(id || '').trim().toLowerCase()))] : [];
  if (products.some((id) => !UUID.test(id)) || products.length > 200) throw new HttpError(400, 'Choose the coupon\'s plugins from your list.');
  const startsAt = momentFrom(body.starts_at, 'The start');
  const endsAt = momentFrom(body.ends_at, 'The end');
  if (startsAt && endsAt && Date.parse(endsAt) <= Date.parse(startsAt)) throw new HttpError(400, 'The coupon has to end after it starts.');
  const perUser = wholeOrNull(body.per_user_limit, 'Uses per buyer', 1000) ?? 1;
  return {
    code,
    kind,
    amount,
    product_ids: products,
    min_total: body.min_total === '' || body.min_total === undefined || body.min_total === null ? 0 : money(body.min_total, 'The minimum order'),
    max_uses: wholeOrNull(body.max_uses, 'Total uses', 1_000_000),
    per_user_limit: perUser,
    starts_at: startsAt,
    ends_at: endsAt,
    active: body.active !== false,
    note: String(body.note || '').trim().slice(0, 300),
  };
}

/** The loyalty settings from the owner's form, bounded. */
export function loyaltyFromForm(body = {}) {
  const earn = money(body.earn_rate ?? 1, 'Points per dollar', { min: 0, max: 1000 });
  const pointValue = Number(body.point_value ?? 0.01);
  if (!Number.isFinite(pointValue) || pointValue <= 0 || pointValue > 1000) throw new HttpError(400, 'What one point is worth must be more than 0 and at most 1000 dollars.');
  const percent = Number(body.max_percent ?? 50);
  if (!Number.isInteger(percent) || percent < 1 || percent > 100) throw new HttpError(400, 'The share of an order points may pay is a whole percentage from 1 to 100.');
  const referral = Number(body.referral_points ?? 0);
  if (!Number.isInteger(referral) || referral < 0 || referral > 999999) throw new HttpError(400, 'Points per referral is a whole number from 0 to 999999.');
  return {
    enabled: body.enabled === true,
    earn_rate: earn,
    point_value: Math.round(pointValue * 10000) / 10000,
    max_percent: percent,
    referral_enabled: body.referral_enabled === true,
    referral_points: referral,
  };
}

/** Names for account ids, from profiles (display name only; never an email here). */
async function namesFor(ctx, ids) {
  const list = [...new Set(ids.filter((id) => UUID.test(String(id || ''))))];
  if (!list.length) return {};
  const rows = await select(ctx, `profiles?id=in.(${list.join(',')})&select=id,display_name`, 'service').catch(() => []);
  return Object.fromEntries(rows.map((row) => [row.id, String(row.display_name || '').trim()]));
}
const nameOf = (names, id) => names[id] || `Buyer ${String(id || '').slice(0, 8)}`;

/* ------------------------------------------------------------------------------------------------- coupons */

export async function listCoupons(ctx) {
  const [coupons, used] = await Promise.all([
    select(ctx, `dev_coupons?select=${COUPON_COLUMNS}&order=created_at.desc&limit=500`, 'service'),
    select(ctx, 'dev_orders?coupon_id=not.is.null&parent_order_id=is.null&status=in.(paid,refunded)&select=coupon_id,discount&limit=10000', 'service'),
  ]);
  const counts = new Map();
  for (const row of used) {
    const entry = counts.get(row.coupon_id) || { uses: 0, given: 0 };
    entry.uses += 1;
    entry.given = Math.round((entry.given + Number(row.discount || 0)) * 100) / 100;
    counts.set(row.coupon_id, entry);
  }
  return { coupons: coupons.map((row) => ({ ...row, uses: counts.get(row.id)?.uses || 0, discount_given: counts.get(row.id)?.given || 0 })) };
}

export async function saveCoupon(ctx, body = {}) {
  const values = couponFromForm(body);
  if (values.product_ids.length) {
    const found = await select(ctx, `dev_products?id=in.(${values.product_ids.join(',')})&managed_by=eq.&select=id`, 'service');
    if (found.length !== values.product_ids.length) throw new HttpError(400, 'One of the chosen plugins no longer exists.');
  }
  const id = String(body.id || '').trim();
  try {
    if (!id) return { coupon: await insert(ctx, 'dev_coupons', values, 'service') };
    if (!UUID.test(id)) throw new HttpError(400, 'Choose a coupon first.');
    const rows = await update(ctx, 'dev_coupons', `id=eq.${enc(id)}`, values, 'service');
    if (!rows.length) throw new HttpError(404, 'That coupon does not exist.');
    return { coupon: rows[0] };
  } catch (error) {
    if (error instanceof HttpError && (error.status === 409 || /duplicate|23505/.test(error.message))) throw new HttpError(409, `A coupon with the code ${values.code} exists already.`);
    throw error;
  }
}

/** A coupon nobody used is deleted; one that was used is switched off instead, so past orders still name it. */
export async function deleteCoupon(ctx, id) {
  if (!UUID.test(String(id || ''))) throw new HttpError(400, 'Choose a coupon first.');
  const used = await select(ctx, `dev_orders?coupon_id=eq.${enc(id)}&select=id&limit=1`, 'service');
  if (used.length) {
    await update(ctx, 'dev_coupons', `id=eq.${enc(id)}`, { active: false }, 'service');
    return { deleted: false, deactivated: true };
  }
  await remove(ctx, 'dev_coupons', `id=eq.${enc(id)}`);
  return { deleted: true };
}

/* ------------------------------------------------------------------------------------------- loyalty points */

export async function loyaltyOverview(ctx) {
  const [settings, accounts, ledger, referrals, buyers] = await Promise.all([
    rpc(ctx, 'dev_loyalty', {}, 'service'),
    select(ctx, 'dev_points_accounts?select=user_id,balance,earned,spent,updated_at&order=balance.desc&limit=200', 'service'),
    select(ctx, 'dev_points_ledger?select=id,user_id,points,balance_after,kind,note,created_at&order=created_at.desc&limit=150', 'service'),
    select(ctx, 'dev_referrals?select=referred_id,referrer_id,code,status,points,reason,created_at,credited_at&order=created_at.desc&limit=150', 'service'),
    select(ctx, 'dev_orders?parent_order_id=is.null&select=buyer_id&order=created_at.desc&limit=500', 'service'),
  ]);
  const ids = [...accounts.map((row) => row.user_id), ...ledger.map((row) => row.user_id), ...referrals.flatMap((row) => [row.referred_id, row.referrer_id]), ...buyers.map((row) => row.buyer_id)];
  const names = await namesFor(ctx, ids);
  const sum = (key) => Math.round(accounts.reduce((total, row) => total + Number(row[key] || 0), 0) * 100) / 100;
  const outstanding = sum('balance');
  return {
    settings,
    totals: { outstanding, outstanding_value: Math.round(outstanding * Number(settings?.point_value || 0) * 100) / 100, earned: sum('earned'), spent: sum('spent') },
    accounts: accounts.map((row) => ({ ...row, name: nameOf(names, row.user_id) })),
    ledger: ledger.map((row) => ({ ...row, name: nameOf(names, row.user_id) })),
    referrals: referrals.map((row) => ({ ...row, referred_name: nameOf(names, row.referred_id), referrer_name: nameOf(names, row.referrer_id) })),
    // Who the owner can give points to: buyers with a points balance or an order, newest first.
    buyers: [...new Set([...accounts.map((row) => row.user_id), ...buyers.map((row) => row.buyer_id)])].slice(0, 300).map((id) => ({ id, name: nameOf(names, id) })),
  };
}

export async function saveLoyalty(ctx, body = {}) {
  const loyalty = loyaltyFromForm(body);
  await update(ctx, 'dev_settings', 'id=eq.true', { loyalty }, 'service');
  return { settings: await rpc(ctx, 'dev_loyalty', {}, 'service') };
}

/** The owner gives or takes points (whole numbers) for one buyer, with a reason the buyer reads. `nonce` makes a double click one change. */
export async function adjustPoints(ctx, actor, body = {}) {
  const userId = String(body.user_id || '').trim();
  if (!UUID.test(userId)) throw new HttpError(400, 'Choose the buyer.');
  const points = Number(body.points);
  if (!Number.isInteger(points) || points === 0 || Math.abs(points) > 1_000_000) throw new HttpError(400, 'Enter a whole number of points to add, or a negative one to take away.');
  const note = String(body.note || '').trim().slice(0, 500);
  const nonce = /^[A-Za-z0-9-]{8,64}$/.test(String(body.nonce || '')) ? String(body.nonce) : '';
  const line = await rpc(ctx, 'dev_points_adjust', { p_user: userId, p_points: points, p_note: note, p_actor: actor.id, p_nonce: nonce }, 'service');
  return { line, repeat: Boolean(line?.repeat) };
}

/** The signed-in buyer's own points, history and referral link (`<origin>/store?ref=CODE`). */
export async function myPoints(ctx, user) {
  const summary = await rpc(ctx, 'dev_points_summary', { p_user: user.id }, 'service');
  const code = summary?.referral?.code || '';
  return { ...summary, referral: summary?.referral ? { ...summary.referral, link: code ? `${ctx.origin}/store?ref=${enc(code)}` : '' } : null };
}
