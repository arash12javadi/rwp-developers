/**
 * Server routes for rwp-developers, served at /api/plugins/rwp-developers/<route> by server.mjs (self-hosted) and
 * api/plugins.ts (Vercel). Registered in server/plugins.mjs.
 *
 * The plugin is the developer's own shop. It calls react-wp.com only when the owner sends a plugin to the React-WP marketplace
 * (`admin/listing/*`, server/listing.mjs, over the site's account link; automatic updates after that): packages live in the developer's Supabase Storage
 * (a private bucket), orders and licences in the developer's database, money goes to the developer's Stripe or
 * NOWPayments account, and licence keys are signed with a key pair the developer's site generates.
 *
 * Who may call what: the store, `verify`, `download` and `public-key` are public (a licence key is the credential for the
 * last two); checkout, claim and `my/*` need a signed-in buyer; `admin/*` needs `manage_options`; the two webhooks are
 * accepted only with the provider's own signature.
 */
import {
  HttpError, currentUser, ensureBucket, requireOwner, rpc, select,
} from './server/supabase.mjs';
import { publicLicenseKey, readSecret, storedSecretNames } from './server/secrets.mjs';
import { gatewayChecks, nowPaymentsPaidOrder, stripePaidOrder, stripeRefunds, verifyNowPaymentsSignature, verifyStripeSignature } from './server/payments.mjs';
import {
  buyerRefunds, cancelRefund, decideRefund, issueRefund, markRefunded, ownerRefunds, recordStripeRefunds, requestRefund, retryRefund, undoRefund,
} from './server/refunds.mjs';
import {
  applyGatewayWebhook, checkProductReleases, claimFree, completePaid, confirmReturn, deleteProduct, downloadForBuyer, downloadForKey, importFromRelease, paymentStatus, readPaymentsConfig,
  packageForSite, releaseDomain, saveProduct, savePayments, setVersionStatus, startCheckout, uploadVersion, verifyKey, verifyStoredPackage, MAX_PACKAGE_BYTES,
  orderExtras, quoteOrder,
} from './server/store.mjs';
import { adjustPoints, deleteCoupon, listCoupons, loyaltyOverview, myPoints, saveCoupon, saveLoyalty } from './server/commerce.mjs';
import {
  buyerContact, cleanRef, emailBuyer, inboxAskSeller, inboxDecide, inboxList, inboxOpen, inboxReply, inboxSellers, inboxThread, pushRevocations,
  reportPendingDeclines, reportPendingPurchases, signedRevocationList,
} from './server/platformSync.mjs';
import { verifySnippet } from './server/license.mjs';
import { refuseManaged, syncMarketplaceMirror } from './server/marketplaceMirror.mjs';
import { autoSendListing, autoSendPending, listingOverview, sendToMarketplace, serviceLinkIo, stopListing } from './server/listing.mjs';

/**
 * Looks for new releases of the shop's GitHub-linked plugins (`checkProductReleases`) and sends each new version to its
 * react-wp.com listing, when it has one. Run when the store or the admin is opened, so a release shows on the next visit with
 * nothing pressed. Bounded by `budgetMs` (the rest finishes in the background where the host allows) and never throws.
 */
async function refreshReleases(ctx, budgetMs, { allListings = false } = {}) {
  const work = checkProductReleases(ctx)
    .then(async ({ changed }) => {
      // The owner's screens also catch up listings sent before (a repository react-wp.com should follow, a missed send).
      // The account link is read with the server key: whoever opened the page, the send is the shop's own.
      if (!ctx.supabase.secretKey) return changed.length;
      const io = serviceLinkIo(ctx);
      if (allListings) return autoSendPending(ctx, { io });
      for (const id of changed) await autoSendListing(ctx, id, { io });
      return changed.length;
    })
    .catch(() => 0);
  return Promise.race([work, new Promise((resolve) => { setTimeout(() => resolve(0), budgetMs).unref?.(); })]);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const enc = encodeURIComponent;

/** Reads a multipart/form-data body: text fields plus one `file` part. */
const parseMultipart = (ctx) => {
  const contentType = String(ctx.headers?.['content-type'] || '');
  if (!contentType.includes('multipart/form-data')) return null;
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!match) return null;
  const boundary = Buffer.from(`--${match[1] || match[2]}`);
  const raw = ctx.rawBody || Buffer.alloc(0);
  const fields = {};
  let file = null;
  let pos = raw.indexOf(boundary);
  while (pos !== -1) {
    const afterBoundary = pos + boundary.length;
    const headerEnd = raw.indexOf('\r\n\r\n', afterBoundary);
    if (headerEnd === -1) break;
    const headerText = raw.slice(afterBoundary, headerEnd).toString('utf8');
    const next = raw.indexOf(boundary, headerEnd + 4);
    if (next === -1) break;
    let value = raw.slice(headerEnd + 4, next);
    if (value.length >= 2 && value[value.length - 2] === 0x0d && value[value.length - 1] === 0x0a) value = value.slice(0, -2);
    const name = /name="([^"]+)"/i.exec(headerText)?.[1];
    const filename = /filename="([^"]+)"/i.exec(headerText)?.[1];
    if (name && !filename) fields[name] = value.toString('utf8');
    if (filename) file = value;
    pos = next;
  }
  return { fields, file };
};

/**
 * A small per-instance limiter for the public routes. It is a brake, not a wall: a serverless deployment has several
 * instances, so the real protections are the signature check (a forged key never reaches the database) and Supabase's own
 * limits. Keyed by the client address the platform reports.
 */
const buckets = new Map();
export const rateLimited = (ctx, name, limit = 40, windowMs = 60_000, now = Date.now()) => {
  const address = String(ctx.headers?.['x-forwarded-for'] || ctx.headers?.['x-real-ip'] || 'local').split(',')[0].trim();
  const key = `${name}|${address}`;
  const entry = buckets.get(key);
  if (!entry || now - entry.at > windowMs) {
    if (buckets.size > 5000) buckets.clear();
    buckets.set(key, { at: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > limit;
};

/** The signed-in account the request carries; a request with no bearer token never reaches the database. */
const signedIn = async (ctx) => {
  if (!ctx.bearerToken) throw new HttpError(401, 'Sign in required.');
  return currentUser(ctx);
};

const tooMany = () => new HttpError(429, 'Too many requests. Wait a minute and try again.');

const isUuid = (value, what = 'plugin') => {
  const text = String(value || '').trim();
  if (!UUID.test(text)) throw new HttpError(400, `Choose a ${what} first.`);
  return text;
};

/** A webhook problem the provider should not retry (the order is not ours to complete) is answered 200. */
const webhookOutcome = async (run) => {
  try {
    await run();
    return { status: 200, body: { received: true } };
  } catch (error) {
    if (error instanceof HttpError && error.status >= 400 && error.status < 500) {
      console.warn(`[rwp-developers] a payment callback was acknowledged but not applied: ${error.message}`);
      return { status: 200, body: { received: true, applied: false } };
    }
    throw error;
  }
};

const developersServer = {
  id: 'rwp-developers',
  // A buyer's own site calls verify/download from its server or browser with only a licence key.
  // `GET store/revoked` is the signed revocation list react-wp.com and buyers' sites read; `POST package` is called server to server.
  cors: ['POST verify', 'POST download', 'GET public-key', 'GET store/revoked'],
  routes: {
    /* ----------------------------------------------------------------------------------------- the store */
    'GET store/catalog': async (ctx) => {
      await refreshReleases(ctx, 6000);
      const products = (await rpc(ctx, 'dev_store_catalog', {}, 'anon')) || [];
      // Whether this shop takes loyalty points, and what one is worth (no balances).
      const loyalty = await rpc(ctx, 'dev_loyalty_public', {}, 'anon').catch(() => null);
      // Every payment method that is switched on and has its credentials: the built-ins and any a plugin added.
      let methods = [];
      if (ctx.supabase.secretKey) {
        const config = await readPaymentsConfig(ctx).catch(() => null);
        const present = config ? await storedSecretNames(ctx).catch(() => null) : null;
        if (config && present) {
          methods = (await gatewayChecks({ config, present })).filter((gateway) => gateway.ready)
            .map((gateway) => ({ id: gateway.id, label: gateway.buyer_label || gateway.label }));
        }
      }
      return { status: 200, body: { products, methods, loyalty } };
    },

    'POST claim': async (ctx) => {
      const user = await signedIn(ctx);
      const body = ctx.json() || {};
      const result = await claimFree(ctx, user, isUuid(body.product_id), { platformRef: cleanRef(body.platform_ref), referral: orderExtras(body).referral });
      return { status: 200, body: { license_key: result.license_key, licenses: result.licenses || [] } };
    },

    // What an order would cost now: the price or sale price, a coupon (with the reason when it does not apply) and points. Writes nothing.
    'POST checkout/quote': async (ctx) => {
      if (rateLimited(ctx, 'quote', 60)) throw tooMany();
      const body = ctx.json() || {};
      const user = ctx.bearerToken ? await currentUser(ctx).catch(() => null) : null;
      return { status: 200, body: await quoteOrder(ctx, user, isUuid(body.product_id), orderExtras(body)), headers: { 'Cache-Control': 'no-store' } };
    },

    'POST checkout/start': async (ctx) => {
      const user = await signedIn(ctx);
      const body = ctx.json() || {};
      const result = await startCheckout(ctx, user, { productId: isUuid(body.product_id), provider: String(body.provider || ''), platformRef: cleanRef(body.platform_ref), ...orderExtras(body) });
      return { status: 200, body: { url: result.url, free: Boolean(result.free) } };
    },

    // The signed-in buyer's loyalty points, their history and referral link.
    'GET my/points': async (ctx) => {
      const user = await signedIn(ctx);
      return { status: 200, body: await myPoints(ctx, user), headers: { 'Cache-Control': 'private, no-store' } };
    },

    // Back from a gateway that confirms on return (PayPal, or a plugin gateway without a webhook): read the payment from the gateway.
    'POST checkout/return': async (ctx) => {
      const user = await signedIn(ctx);
      const body = ctx.json() || {};
      return { status: 200, body: await confirmReturn(ctx, user, { orderId: isUuid(body.order_id, 'order'), gatewayId: String(body.gateway || ''), query: body.query }) };
    },

    'GET my/licenses': async (ctx) => {
      await signedIn(ctx);
      return { status: 200, body: { licenses: (await rpc(ctx, 'dev_my_licenses', {}, 'user')) || [] } };
    },

    'POST my/download': async (ctx) => {
      const user = await signedIn(ctx);
      return { status: 200, body: await downloadForBuyer(ctx, user, isUuid(ctx.json()?.license_id, 'licence')) };
    },

    'POST my/release-domain': async (ctx) => {
      const user = await signedIn(ctx);
      return { status: 200, body: await releaseDomain(ctx, user, isUuid(ctx.json()?.license_id, 'licence')) };
    },

    // Refunds (server/refunds.mjs): the buyer asks; the owner of this shop answers (no is final) or refunds an order directly.
    'GET my/refunds': async (ctx) => {
      const user = await signedIn(ctx);
      return { status: 200, body: await buyerRefunds(ctx, user) };
    },

    'POST my/refund-request': async (ctx) => {
      const user = await signedIn(ctx);
      return { status: 200, body: await requestRefund(ctx, user, ctx.json() || {}) };
    },

    'POST my/refund-cancel': async (ctx) => {
      const user = await signedIn(ctx);
      return { status: 200, body: await cancelRefund(ctx, user, ctx.json() || {}) };
    },

    // The signed list of every revoked licence serial of this shop (RWPDCRL1, server/platformSync.mjs). Public: serials only.
    'GET store/revoked': async (ctx) => {
      if (rateLimited(ctx, 'revoked', 60)) throw tooMany();
      return { status: 200, body: await signedRevocationList(ctx), headers: { 'Cache-Control': 'public, max-age=60' } };
    },

    /* ------------------------------------------------------------------ licence check for a buyer's site */
    'GET public-key': async (ctx) => {
      if (rateLimited(ctx, 'public-key')) throw tooMany();
      return { status: 200, body: { algorithm: 'ed25519', format: 'RWPD1', public_key: await publicLicenseKey(ctx) } };
    },

    'POST verify': async (ctx) => {
      if (rateLimited(ctx, 'verify')) throw tooMany();
      const body = ctx.json() || {};
      if (!String(body.license_key || '').trim()) throw new HttpError(400, 'Send the licence key.');
      return { status: 200, body: await verifyKey(ctx, { key: body.license_key, domain: body.domain }) };
    },

    'POST download': async (ctx) => {
      if (rateLimited(ctx, 'download', 20)) throw tooMany();
      const body = ctx.json() || {};
      if (!String(body.license_key || '').trim()) throw new HttpError(400, 'Send the licence key.');
      if (!String(body.domain || '').trim()) throw new HttpError(400, 'Send the address of the site the plugin is for (its domain).');
      return { status: 200, body: await downloadForKey(ctx, { key: body.license_key, domain: body.domain }) };
    },

    // A buyer's site installs or updates the plugin by itself: a signed description of the package for that site's host
    // (RWPDPKG1, the shop's licence key pair). A priced plugin is the buyer's protected, watermarked copy.
    'POST package': async (ctx) => {
      if (rateLimited(ctx, 'package', 20)) throw tooMany();
      const body = ctx.json() || {};
      if (!String(body.license_key || '').trim()) throw new HttpError(400, 'Send the licence key.');
      return { status: 200, body: await packageForSite(ctx, { key: body.license_key, domain: body.domain }), headers: { 'Cache-Control': 'no-store' } };
    },

    /* ---------------------------------------------------------------------------------------- webhooks */
    'POST webhook/stripe': async (ctx) => {
      const secret = await readSecret(ctx, 'stripe_webhook_secret');
      if (!secret) throw new HttpError(501, 'The Stripe webhook secret is not set.');
      if (!verifyStripeSignature(ctx.rawBody || Buffer.alloc(0), String(ctx.headers?.['stripe-signature'] || ''), secret)) {
        throw new HttpError(400, 'The Stripe signature does not verify.');
      }
      let event;
      try { event = JSON.parse(Buffer.from(ctx.rawBody).toString('utf8')); } catch { throw new HttpError(400, 'The event is not valid JSON.'); }
      // A refund: ours settles its request; one made in the Stripe dashboard is recorded once.
      const refunds = stripeRefunds(event);
      if (refunds.length) return { status: 200, body: { received: true, refunds: await recordStripeRefunds(ctx, refunds) } };
      const paid = stripePaidOrder(event);
      if (!paid) return { status: 200, body: { received: true } };
      return webhookOutcome(async () => {
        const order = (await select(ctx, `dev_orders?id=eq.${enc(paid.orderId)}&select=provider`, 'service'))[0];
        if (!order || order.provider !== 'stripe') throw new HttpError(404, 'That order is not a Stripe order of this shop.');
        await completePaid(ctx, paid);
      });
    },

    'POST webhook/nowpayments': async (ctx) => {
      const secret = await readSecret(ctx, 'nowpayments_ipn_secret');
      if (!secret) throw new HttpError(501, 'The NOWPayments IPN secret is not set.');
      if (!verifyNowPaymentsSignature(ctx.rawBody || Buffer.alloc(0), String(ctx.headers?.['x-nowpayments-sig'] || ''), secret)) {
        throw new HttpError(400, 'The NOWPayments signature does not verify.');
      }
      let payload;
      try { payload = JSON.parse(Buffer.from(ctx.rawBody).toString('utf8')); } catch { throw new HttpError(400, 'The IPN is not valid JSON.'); }
      const paid = nowPaymentsPaidOrder(payload);
      if (!paid) return { status: 200, body: { received: true } };
      return webhookOutcome(async () => {
        const order = (await select(ctx, `dev_orders?id=eq.${enc(paid.orderId)}&select=provider`, 'service'))[0];
        if (!order || order.provider !== 'nowpayments') throw new HttpError(404, 'That order is not a NOWPayments order of this shop.');
        await completePaid(ctx, paid);
      });
    },

    // Any gateway this shop offers, by id (a plugin gateway's callback address; the built-ins keep their own addresses above).
    // An unverified call is refused (401) and changes nothing; a verified payment for an order that is not this gateway's is acknowledged.
    'POST webhook/gateway/:id': async (ctx) => ({
      status: 200,
      body: await applyGatewayWebhook(ctx, { gatewayId: String(ctx.params?.id || ''), rawBody: ctx.rawBody || Buffer.alloc(0), headers: ctx.headers || {} }),
    }),

    /* ------------------------------------------------------------------------------------- the owner */
    'GET admin/status': async (ctx) => {
      await requireOwner(ctx);
      await refreshReleases(ctx, 8000, { allListings: true });
      // Catch up with react-wp.com: sales still to report to buyers' accounts, revoked keys and declined refunds it was not told about yet.
      if (ctx.supabase.secretKey) {
        await Promise.race([
          Promise.all([reportPendingPurchases(ctx).catch(() => 0), pushRevocations(ctx).catch(() => null), reportPendingDeclines(ctx).catch(() => 0)]),
          new Promise((resolve) => { setTimeout(resolve, 6000).unref?.(); }),
        ]);
      }
      const status = await paymentStatus(ctx);
      return {
        status: 200,
        body: { ...status, max_package_mb: MAX_PACKAGE_BYTES / 1024 / 1024, snippet: status.license_public_key ? verifySnippet(status.license_public_key) : '' },
      };
    },

    'GET admin/refunds': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await ownerRefunds(ctx) };
    },

    'POST admin/refunds/decide': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await decideRefund(ctx, await signedIn(ctx), ctx.json() || {}) };
    },

    'POST admin/refunds/issue': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await issueRefund(ctx, await signedIn(ctx), ctx.json() || {}) };
    },

    'POST admin/refunds/send': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await retryRefund(ctx, await signedIn(ctx), ctx.json() || {}) };
    },

    'POST admin/refunds/mark-paid': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await markRefunded(ctx, await signedIn(ctx), ctx.json() || {}) };
    },

    // Takes back an approval that was not sent yet (a buyer's request waits for an answer again; the owner's own refund is cancelled).
    'POST admin/refunds/undo': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await undoRefund(ctx, await signedIn(ctx), ctx.json() || {}) };
    },

    // The buyer of one order (name, email, whether react-wp.com can reach them), read on demand; and an email to them.
    'POST admin/orders/contact': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await buyerContact(ctx, ctx.json()?.order_id) };
    },
    'POST admin/orders/email': async (ctx) => {
      await requireOwner(ctx);
      const owner = await signedIn(ctx);
      return { status: 200, body: await emailBuyer(ctx, ctx.json() || {}, { replyTo: owner?.email || '' }) };
    },

    // Messages from react-wp.com about this shop's plugins: pre-sale questions, support and refund requests (server/platformSync.mjs).
    // `?scope=buyer`: this account's conversations with sellers of plugins it bought.
    'GET admin/inbox': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await inboxList(ctx, undefined, ctx.query?.scope === 'buyer' ? 'buyer' : 'seller') };
    },
    'POST admin/inbox/open': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await inboxOpen(ctx, ctx.json() || {}) };
    },
    'GET admin/inbox/sellers': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await inboxSellers(ctx) };
    },
    'POST admin/inbox/ask-seller': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await inboxAskSeller(ctx, ctx.json() || {}) };
    },
    'POST admin/inbox/thread': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await inboxThread(ctx, ctx.json()?.ticket_id) };
    },
    'POST admin/inbox/reply': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await inboxReply(ctx, ctx.json()?.ticket_id, ctx.json()?.message) };
    },
    'POST admin/inbox/decide': async (ctx) => {
      await requireOwner(ctx);
      const owner = await signedIn(ctx);
      return { status: 200, body: await inboxDecide(ctx, owner, ctx.json() || {}, { refund: (input) => issueRefund(ctx, owner, input) }) };
    },

    // Coupons and loyalty points (server/commerce.mjs).
    'GET admin/coupons': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await listCoupons(ctx) };
    },
    'POST admin/coupons/save': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await saveCoupon(ctx, ctx.json() || {}) };
    },
    'POST admin/coupons/delete': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await deleteCoupon(ctx, ctx.json()?.id) };
    },
    'GET admin/loyalty': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await loyaltyOverview(ctx) };
    },
    'POST admin/loyalty/save': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await saveLoyalty(ctx, ctx.json() || {}) };
    },
    'POST admin/loyalty/adjust': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await adjustPoints(ctx, await signedIn(ctx), ctx.json() || {}) };
    },

    'POST admin/payments/save': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await savePayments(ctx, ctx.json() || {}) };
    },

    'POST admin/bucket/prepare': async (ctx) => {
      await requireOwner(ctx);
      await ensureBucket(ctx);
      return { status: 200, body: { ready: true } };
    },

    // Copies the owner's marketplace plugins into this list (the marketplace rules them). Quiet when the marketplace is not installed.
    'POST admin/marketplace/sync': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await syncMarketplaceMirror(ctx) };
    },

    'POST admin/products/save': async (ctx) => {
      await requireOwner(ctx);
      const user = await signedIn(ctx);
      if (ctx.json()?.id) await refuseManaged(ctx, { productId: isUuid(ctx.json().id) });
      const saved = await saveProduct(ctx, ctx.json() || {}, user.id);
      return { status: 200, body: { product: saved, listing_update: await autoSendListing(ctx, saved?.id) } };
    },

    // The React-WP marketplace listing of this shop's plugins (server/listing.mjs): over the site's account link.
    'GET admin/listing': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await listingOverview(ctx, { refresh: String(ctx.query?.refresh || '') === '1' }) };
    },

    'POST admin/listing/send': async (ctx) => {
      await requireOwner(ctx);
      const productId = isUuid(ctx.json()?.product_id);
      await refuseManaged(ctx, { productId });
      return { status: 200, body: await sendToMarketplace(ctx, { productId, backupConsent: ctx.json()?.backup_consent === true }) };
    },

    'POST admin/listing/stop': async (ctx) => {
      await requireOwner(ctx);
      return { status: 200, body: await stopListing(ctx, isUuid(ctx.json()?.product_id)) };
    },

    'POST admin/products/delete': async (ctx) => {
      await requireOwner(ctx);
      await refuseManaged(ctx, { productId: isUuid(ctx.json()?.id) });
      return { status: 200, body: await deleteProduct(ctx, isUuid(ctx.json()?.id)) };
    },

    'POST admin/versions/upload': async (ctx) => {
      await requireOwner(ctx);
      const user = await signedIn(ctx);
      const parsed = parseMultipart(ctx);
      if (!parsed?.file) throw new HttpError(400, 'Choose the plugin ZIP to upload.');
      const fields = parsed.fields;
      await refuseManaged(ctx, { productId: isUuid(fields.product_id) });
      const result = await uploadVersion(ctx, {
        productId: isUuid(fields.product_id), version: fields.version, changelog: fields.changelog,
        bytes: new Uint8Array(parsed.file), acceptFindings: fields.accept_findings === 'true', userId: user.id,
      });
      return { status: 201, body: { ...result, listing_update: await autoSendListing(ctx, isUuid(fields.product_id)) } };
    },

    'POST admin/versions/status': async (ctx) => {
      await requireOwner(ctx);
      const body = ctx.json() || {};
      await refuseManaged(ctx, { versionId: isUuid(body.version_id, 'version') });
      const result = await setVersionStatus(ctx, { versionId: isUuid(body.version_id, 'version'), status: String(body.status || '') });
      const productId = (await select(ctx, `dev_versions?id=eq.${enc(isUuid(body.version_id, 'version'))}&select=product_id`, 'service'))[0]?.product_id;
      return { status: 200, body: { ...result, listing_update: await autoSendListing(ctx, productId) } };
    },

    'POST admin/versions/verify': async (ctx) => {
      await requireOwner(ctx);
      await refuseManaged(ctx, { versionId: isUuid(ctx.json()?.version_id, 'version') });
      return { status: 200, body: await verifyStoredPackage(ctx, isUuid(ctx.json()?.version_id, 'version')) };
    },

    // A plugin published from a public GitHub repository's latest release: a new plugin (repository_url) or a new version of one
    // that is already linked (product_id). Used by the button and by the admin's own periodic check.
    'POST admin/source/import': async (ctx) => {
      await requireOwner(ctx);
      const user = await signedIn(ctx);
      const body = ctx.json() || {};
      const productId = body.product_id ? isUuid(body.product_id) : '';
      if (!productId && !String(body.repository_url || '').trim()) throw new HttpError(400, 'Enter the address of the GitHub repository.');
      if (productId) await refuseManaged(ctx, { productId });
      const result = await importFromRelease(ctx, {
        productId, repositoryUrl: body.repository_url, acceptFindings: body.accept_findings === true, userId: user.id, token: body.token,
      });
      return { status: 200, body: { ...result, listing_update: result?.changed ? await autoSendListing(ctx, result.product_id) : { sent: false } } };
    },
  },
};

export default developersServer;
