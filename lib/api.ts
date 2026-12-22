import { describeDbError, getSupabaseClient } from '../../../src/lib/db';
import type {
  DevLicense, DevOrder, DevProduct, DevRefund, DevRefundResult, DevVersion, ImportResult, ListingOverview, ListingSendResult, MyLicense,
  PaymentSettingsInput, PaymentStatus, StoreCatalog, UploadResult, InboxTicket, InboxThread, BuyerContact, SellerPlugin,
  DevCoupon, LoyaltyOverview, LoyaltySettings, MyPoints, OrderQuote,
} from './types';

const ROUTES = '/api/plugins/rwp-developers';

const accessToken = async (): Promise<string> => {
  const { data } = await getSupabaseClient().auth.getSession();
  return data.session?.access_token || '';
};

/** One call to this plugin's server routes. A refusal is thrown as an Error carrying the server's own sentence. */
async function request<T>(route: string, method: 'GET' | 'POST', body?: BodyInit, json = false): Promise<T> {
  const headers: Record<string, string> = {};
  const token = await accessToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (json) headers['Content-Type'] = 'application/json';
  let response: Response;
  try {
    response = await fetch(`${ROUTES}/${route}`, { method, headers, body });
  } catch {
    throw new Error('The shop server could not be reached. Check your connection and try again.');
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = payload?.error || payload?.message;
    if (response.status === 404 && !detail) {
      throw new Error('This site has no developer shop server. It needs the Node server (npm start) or the Vercel functions, and the Developers plugin activated.');
    }
    throw new Error(detail || `The shop server answered HTTP ${response.status}.`);
  }
  return payload as T;
}

const post = <T>(route: string, body: Record<string, unknown> = {}) => request<T>(route, 'POST', JSON.stringify(body), true);
const get = <T>(route: string) => request<T>(route, 'GET');

/* --------------------------------------------------------------------------------------------- the store */

const REF_KEY = 'rwp_platform_ref';
const REF = /^[A-Za-z0-9_-]{16,100}$/;

/**
 * The react-wp.com buyer reference a buyer arrived with (`?rwp_ref=`, made by react-wp.com when a signed-in buyer pressed Buy there).
 * Kept for this browser tab, so signing in here on the way does not lose it. Sent with the order, so this shop can report the paid
 * sale back to the buyer's react-wp.com account. It is not a credential: react-wp.com accepts it once, for that plugin, from this shop.
 */
export const platformRef = (): string => {
  if (typeof window === 'undefined') return '';
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('rwp_ref') || '';
    if (REF.test(fromUrl)) {
      window.sessionStorage.setItem(REF_KEY, fromUrl);
      return fromUrl;
    }
    const kept = window.sessionStorage.getItem(REF_KEY) || '';
    return REF.test(kept) ? kept : '';
  } catch {
    return '';
  }
};
export const forgetPlatformRef = () => {
  try { window.sessionStorage.removeItem(REF_KEY); } catch { /* storage unavailable */ }
};
export const loadStore = () => get<StoreCatalog>('store/catalog');
export const claimPlugin = (productId: string) =>
  post<{ license_key: string }>('claim', { product_id: productId, platform_ref: platformRef() || undefined, referral: shopReferral() || undefined });

const SHOP_REF_KEY = 'rwp_shop_ref';
/**
 * This shop's referral code (`?ref=CODE` on /store), kept in this browser for 30 days so a visitor can sign up first. Sent with their
 * orders; it only counts for a buyer who has not paid for anything here before, and only once.
 */
export const shopReferral = (): string => {
  if (typeof window === 'undefined') return '';
  try {
    const fromUrl = (new URLSearchParams(window.location.search).get('ref') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (/^[A-Z2-9]{8}$/.test(fromUrl)) {
      window.localStorage.setItem(SHOP_REF_KEY, JSON.stringify({ code: fromUrl, at: Date.now() }));
      return fromUrl;
    }
    const kept = JSON.parse(window.localStorage.getItem(SHOP_REF_KEY) || 'null') as { code?: string; at?: number } | null;
    if (kept?.code && /^[A-Z2-9]{8}$/.test(kept.code) && Number(kept.at) > Date.now() - 30 * 86400000) return kept.code;
    window.localStorage.removeItem(SHOP_REF_KEY);
  } catch {
    /* storage unavailable */
  }
  return '';
};
/** What an order would cost now, with a coupon and/or points. Writes nothing. */
export const quoteOrder = (productId: string, coupon: string, usePoints: boolean) =>
  post<OrderQuote>('checkout/quote', { product_id: productId, coupon, use_points: usePoints });
export const myPoints = () => get<MyPoints>('my/points');
/** Back from a gateway that confirms on return: the server reads the payment from the gateway. */
export const confirmCheckout = (orderId: string, gateway: string, query: Record<string, string>) =>
  post<{ status: string; pending?: boolean }>('checkout/return', { order_id: orderId, gateway, query });
export const startCheckout = (productId: string, provider: string, extras: { coupon?: string; usePoints?: boolean } = {}) =>
  post<{ url: string; free?: boolean }>('checkout/start', {
    product_id: productId, provider, platform_ref: platformRef() || undefined,
    coupon: extras.coupon || undefined, use_points: extras.usePoints === true, referral: shopReferral() || undefined,
  });
export const myLicenses = () => get<{ licenses: MyLicense[] }>('my/licenses').then((answer) => answer.licenses);
export const downloadMine = (licenseId: string) => post<{ download_url: string; version: string; sha256: string }>('my/download', { license_id: licenseId });
export const releaseMyDomain = (licenseId: string) => post<{ released: boolean }>('my/release-domain', { license_id: licenseId });
/** Refunds, the buyer's side: ask the shop's owner (their answer is final), see the answer, withdraw while it waits. */
export const myRefunds = () => get<{ refunds: DevRefund[] }>('my/refunds').then((answer) => answer.refunds);
export const askForRefund = (orderId: string, reason: string, amount?: number | null) =>
  post<{ refund: DevRefund; automatic?: boolean; sent?: boolean }>('my/refund-request', { order_id: orderId, reason, ...(amount ? { amount } : {}) });
export const withdrawRefund = (refundId: string) => post<{ refund: DevRefund }>('my/refund-cancel', { refund_id: refundId });

/** Refunds, the owner's side. A Stripe refund is sent on approval; a NOWPayments (USDT) refund is sent by hand and then recorded. */
export const ownerRefunds = () => get<{ refunds: DevRefund[] }>('admin/refunds').then((answer) => answer.refunds);
export const decideRefund = (refundId: string, approve: boolean, note: string, revoke = false) =>
  post<DevRefundResult>('admin/refunds/decide', { refund_id: refundId, approve, note, revoke });
export const issueRefund = (input: { order_id: string; amount?: number | null; note: string; revoke: boolean; manual: boolean; payout_reference?: string }) =>
  post<DevRefundResult>('admin/refunds/issue', input);
export const retryRefund = (refundId: string) => post<DevRefundResult>('admin/refunds/send', { refund_id: refundId });
export const markRefundPaid = (refundId: string, payoutReference: string) =>
  post<DevRefundResult>('admin/refunds/mark-paid', { refund_id: refundId, payout_reference: payoutReference });

/* -------------------------------------------------------------------------------------------- the owner */
export const adminStatus = () => get<PaymentStatus>('admin/status');
/** Coupons and loyalty points (20261216). */
export const listCoupons = () => get<{ coupons: DevCoupon[] }>('admin/coupons').then((answer) => answer.coupons);
export const saveCoupon = (input: Partial<DevCoupon>) => post<{ coupon: DevCoupon }>('admin/coupons/save', input as Record<string, unknown>);
export const deleteCoupon = (id: string) => post<{ deleted: boolean; deactivated?: boolean }>('admin/coupons/delete', { id });
export const loyaltyOverview = () => get<LoyaltyOverview>('admin/loyalty');
export const saveLoyalty = (input: LoyaltySettings) => post<{ settings: LoyaltySettings }>('admin/loyalty/save', input as unknown as Record<string, unknown>);
export const adjustPoints = (input: { user_id: string; points: number; note: string; nonce: string }) =>
  post<{ line: { balance_after: number }; repeat: boolean }>('admin/loyalty/adjust', input);

/* -------------------------------------------------------------- messages from react-wp.com (the shop's inbox) */
/** `seller`: conversations with buyers of this shop's plugins; `buyer`: with sellers of plugins this account bought. */
export const inboxList = (scope: 'seller' | 'buyer' = 'seller') => get<{ tickets: InboxTicket[] }>(`admin/inbox${scope === 'buyer' ? '?scope=buyer' : ''}`);
/** Starts a conversation on react-wp.com with the buyer of one order. */
export const inboxOpen = (input: { order_id: string; subject: string; message: string }) => post<{ ticket: { id: string } }>('admin/inbox/open', input);
export const inboxSellers = () => get<{ plugins: SellerPlugin[] }>('admin/inbox/sellers');
export const inboxAskSeller = (input: { plugin_id: string; subject: string; message: string }) => post<{ ticket: { id: string } }>('admin/inbox/ask-seller', input);
export const buyerContact = (orderId: string) => post<BuyerContact>('admin/orders/contact', { order_id: orderId });
export const emailBuyer = (input: { order_id: string; subject: string; message: string }) => post<{ sent: boolean }>('admin/orders/email', input);
export const undoRefund = (refundId: string) => post<{ refund: DevRefund }>('admin/refunds/undo', { refund_id: refundId });
export const inboxThread = (ticketId: string) => post<InboxThread>('admin/inbox/thread', { ticket_id: ticketId });
export const inboxReply = (ticketId: string, message: string) => post<InboxThread>('admin/inbox/reply', { ticket_id: ticketId, message });
export const inboxDecide = (input: { ticket_id: string; decision: 'approve' | 'decline'; reason: string; amount?: number | null; manual?: boolean; payout_reference?: string }) =>
  post<{ sent?: boolean; reported?: boolean; message?: string }>('admin/inbox/decide', input);
export const savePayments = (input: PaymentSettingsInput) => post<PaymentStatus>('admin/payments/save', input as unknown as Record<string, unknown>);
/** Copies the owner's marketplace plugins into this list. Answers `available: false` when the marketplace is not installed. */
export const syncMarketplace = () => post<{ available: boolean; created: number; updated: number; archived: number; errors: string[] }>('admin/marketplace/sync');
export const prepareBucket = () => post<{ ready: boolean }>('admin/bucket/prepare');
export const saveProduct = (input: Partial<DevProduct> & { id?: string }) => post<{ product: DevProduct }>('admin/products/save', input as Record<string, unknown>);
export const deleteProduct = (id: string) => post<{ deleted: boolean }>('admin/products/delete', { id });
export const setVersionStatus = (versionId: string, status: 'published' | 'withdrawn') => post<{ current_version: string }>('admin/versions/status', { version_id: versionId, status });
export const verifyStored = (versionId: string) => post<{ ok: boolean }>('admin/versions/verify', { version_id: versionId });
export const importRelease = (input: { repository_url?: string; product_id?: string; accept_findings?: boolean; token?: string }) => post<ImportResult>('admin/source/import', input);
/** The React-WP marketplace listing of this shop's plugins. `refresh` also asks react-wp.com for each listing's status. */
export const listingOverview = (refresh = false) => get<ListingOverview>(`admin/listing${refresh ? '?refresh=1' : ''}`);
export const sendListing = (productId: string, backupConsent = false) =>
  post<ListingSendResult>('admin/listing/send', { product_id: productId, backup_consent: backupConsent });
export const stopListing = (productId: string) => post<{ listing: ListingOverview['listings'][number] }>('admin/listing/stop', { product_id: productId });

/** The ZIP goes as multipart, so a large package is not base64-inflated into a JSON body. */
export const uploadVersion = (input: { productId: string; version: string; changelog: string; file: File; acceptFindings: boolean }) => {
  const form = new FormData();
  form.set('product_id', input.productId);
  form.set('version', input.version);
  form.set('changelog', input.changelog);
  form.set('accept_findings', input.acceptFindings ? 'true' : 'false');
  form.set('file', input.file, input.file.name);
  return request<UploadResult>('admin/versions/upload', 'POST', form);
};

/* The owner's lists are read straight from the database: row level security lets only manage_options see them. */
const must = <T>(result: { data: T | null; error: unknown }): T => {
  if (result.error) throw new Error(describeDbError(result.error));
  return (result.data ?? ([] as unknown)) as T;
};

/** A bundle of plugins the Marketplace sells (rwp-plugin-marketplace): made there, sold through its checkout. Owner only, checked in SQL. */
export const saveMarketplaceBundle = async (bundle: { slug: string; title: string; price: number; items: string[]; description?: string; category?: string }) =>
  must<{ id: string; slug: string; title: string; status: string }>(await getSupabaseClient().rpc('rwp_marketplace_owner_save_bundle', { p: bundle }) as { data: { id: string; slug: string; title: string; status: string } | null; error: unknown });

export const listProducts = async () => must<DevProduct[]>(await getSupabaseClient().from('dev_products').select('*').order('created_at', { ascending: false }));
export const listVersions = async (productId: string) =>
  must<DevVersion[]>(await getSupabaseClient().from('dev_versions').select('*').eq('product_id', productId).order('created_at', { ascending: false }));
export const listOrders = async () =>
  must<DevOrder[]>(await getSupabaseClient().from('dev_orders').select('id,product_id,buyer_id,provider,amount,currency,status,created_at,paid_at,refunded_amount,platform_reported_at,platform_error,list_price,discount,coupon_code,points_used,points_value,points_earned,parent_order_id,dev_products(title,slug)').order('created_at', { ascending: false }).limit(200));
export const listLicenses = async () =>
  must<DevLicense[]>(await getSupabaseClient().from('dev_licenses').select('id,product_id,user_id,serial,status,expires_at,domain,created_at,dev_products(title,slug)').order('created_at', { ascending: false }).limit(200));

export const setLicenseStatus = async (id: string, revoked: boolean) => {
  const rows = must<Array<{ id: string }>>(await getSupabaseClient().from('dev_licenses')
    .update({ status: revoked ? 'revoked' : 'active', revoked_at: revoked ? new Date().toISOString() : null }).eq('id', id).select('id'));
  if (!rows.length) throw new Error('The change was refused: only an administrator can revoke a licence.');
};
export const clearLicenseDomain = async (id: string) => {
  const rows = must<Array<{ id: string }>>(await getSupabaseClient().from('dev_licenses').update({ domain: null }).eq('id', id).select('id'));
  if (!rows.length) throw new Error('The change was refused: only an administrator can release a site.');
};
