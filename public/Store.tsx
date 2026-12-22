import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { getSupabaseClient } from '../../../src/lib/db';
import {
  askForRefund, claimPlugin, confirmCheckout, downloadMine, forgetPlatformRef, loadStore, myLicenses, myPoints, myRefunds, platformRef, quoteOrder, releaseMyDomain,
  shopReferral, startCheckout, withdrawRefund,
} from '../lib/api';
import type { DevRefund, DevRefundStatus, LoyaltySettings, MyLicense, MyPoints, OrderQuote, StoreCatalog, StoreProduct } from '../lib/types';
import { describeRules, refundWindow } from '../lib/sellingRules.mjs';
import styles from '../developers.module.css';

const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);
const usd = (value: number) => `$${Number(value || 0).toFixed(2)}`;
const onSale = (product: StoreProduct) => product.sale_price !== null && product.sale_price !== undefined && Number(product.sale_price) < Number(product.price);
const priceLabel = (product: StoreProduct) => {
  if (!(Number(product.price) > 0)) return 'Free';
  const term = product.license_days ? ` / ${product.license_days} days` : '';
  return onSale(product) ? `${usd(Number(product.sale_price))}${term}` : `${usd(Number(product.price))}${term}`;
};

function useUser(): string | null {
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const client = getSupabaseClient();
    void client.auth.getSession().then(({ data }) => { if (live) setId(data.session?.user.id || ''); });
    const { data } = client.auth.onAuthStateChange((_event, session) => { if (live) setId(session?.user.id || ''); });
    return () => { live = false; data.subscription.unsubscribe(); };
  }, []);
  return id;
}

/**
 * The developer's public shop: the plugins on sale, a way to pay or claim, and the signed-in buyer's own licences with
 * their downloads. The price shown is for reading only; the amount that is charged is read again on the server.
 */
export default function Store({ title = 'Plugins', intro = '' }: { title?: string; intro?: string }) {
  const user = useUser();
  const [catalog, setCatalog] = useState<StoreCatalog | null>(null);
  const [licenses, setLicenses] = useState<MyLicense[]>([]);
  const [points, setPoints] = useState<MyPoints | null>(null);
  // `?ref=CODE`: another buyer's referral link. Remembered in this browser and sent with this visitor's first order.
  useEffect(() => { shopReferral(); }, []);
  const [refunds, setRefunds] = useState<DevRefund[]>([]);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const params = typeof window === 'undefined' ? new URLSearchParams() : new URLSearchParams(window.location.search);
  const returned = params.get('paid') === '1';
  // Back from a gateway that confirms on return (PayPal, or a plugin's): the server reads the payment from the gateway once.
  const returnedGateway = (params.get('gateway') || '').trim();
  const returnedOrder = (params.get('order') || '').trim();
  const confirmed = useRef(false);
  // `?plugin=<id>`: a buyer sent here by Buy on react-wp.com/plugins. That plugin is shown first and highlighted.
  const wanted = (params.get('plugin') || '').trim().toLowerCase();
  const here = typeof window === 'undefined' ? '/store' : `${window.location.pathname}${wanted ? `?plugin=${encodeURIComponent(wanted)}` : ''}`;
  const products = catalog
    ? [...catalog.products].sort((a, b) => Number(b.slug === wanted) - Number(a.slug === wanted))
    : [];
  const focused = wanted ? products.find((product) => product.slug === wanted) : undefined;

  useEffect(() => {
    if (focused && typeof document !== 'undefined') document.getElementById(`plugin-${focused.slug}`)?.scrollIntoView({ block: 'center' });
  }, [focused]);

  const loadLicenses = useCallback(async () => {
    try { setLicenses(await myLicenses()); } catch { setLicenses([]); }
    // Points are an extra: when they cannot be read (or the shop has none), nothing else changes.
    try { setPoints(await myPoints()); } catch { setPoints(null); }
    // Refund requests are a convenience on top of the list: if they cannot be read, the licences still show.
    try { setRefunds(await myRefunds()); } catch { setRefunds([]); }
  }, []);

  // A buyer sent by react-wp.com carries `?rwp_ref=`: kept for this tab (signing in here must not lose it), sent with the order so
  // the paid sale is added to the buyer's react-wp.com account, and forgotten once they are back from paying.
  const linkedToPlatform = Boolean(platformRef());
  useEffect(() => { if (returned) forgetPlatformRef(); }, [returned]);

  useEffect(() => {
    loadStore().then(setCatalog).catch((loadError: unknown) => { setCatalog({ products: [], methods: [] }); setError(errorText(loadError, 'The shop could not be loaded.')); });
  }, []);

  useEffect(() => { if (user) void loadLicenses(); else { setLicenses([]); setPoints(null); } }, [user, loadLicenses]);

  useEffect(() => {
    if (!returned || !user || !returnedGateway || !returnedOrder || confirmed.current) return;
    confirmed.current = true;
    const query = Object.fromEntries(params.entries());
    confirmCheckout(returnedOrder, returnedGateway, query).then(() => loadLicenses()).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [returned, user, returnedGateway, returnedOrder, loadLicenses]);

  // Coming back from the payment page: the provider's confirmation reaches the shop a moment later, so look a few times.
  useEffect(() => {
    if (!returned || !user) return;
    setMessage('Thank you. Waiting for the payment to be confirmed…');
    let tries = 0;
    const timer = window.setInterval(async () => {
      tries += 1;
      await loadLicenses();
      if (tries >= 8) {
        window.clearInterval(timer);
        setMessage('Your payment can take a few minutes to be confirmed. Your licence will appear below as soon as it is.');
      }
    }, 4000);
    return () => window.clearInterval(timer);
  }, [returned, user, loadLicenses]);

  useEffect(() => {
    if (returned && licenses.length) setMessage('Your payment was confirmed. Your licence is below.');
  }, [returned, licenses.length]);

  const owned = (product: StoreProduct) => licenses.some((license) => license.plugin === product.slug && license.status === 'active' && (!license.expires_at || Date.parse(license.expires_at) > Date.now()));

  const act = async (id: string, run: () => Promise<void>) => {
    setBusy(id);
    setError('');
    setMessage('');
    try { await run(); } catch (actionError) { setError(errorText(actionError, 'That did not work.')); } finally { setBusy(''); }
  };

  const claim = (product: StoreProduct) => act(product.id, async () => {
    await claimPlugin(product.id);
    await loadLicenses();
    setMessage(`“${product.title}” is yours. Your licence and download are below.`);
  });

  const pay = (product: StoreProduct, provider: string, extras: { coupon?: string; usePoints?: boolean } = {}) => act(`${product.id}:${provider}`, async () => {
    const { url, free } = await startCheckout(product.id, provider, extras);
    if (free) {
      await loadLicenses();
      setMessage(`“${product.title}” is yours. Your licence and download are below.`);
      return;
    }
    window.location.assign(url);
  });

  const download = (license: MyLicense) => act(license.id, async () => {
    const result = await downloadMine(license.id);
    window.location.assign(result.download_url);
  });

  const release = (license: MyLicense) => act(license.id, async () => {
    await releaseMyDomain(license.id);
    await loadLicenses();
    setMessage('The site was released. The key can be used on a new site.');
  });

  const copy = async (license: MyLicense) => {
    try { await navigator.clipboard.writeText(license.license_key); setMessage('Licence key copied.'); } catch { setError('Select the key and copy it by hand.'); }
  };

  return (
    <div className={styles.store}>
      <div className={styles.storeHead}>
        <h1 className={styles.title}>{title}</h1>
        {intro && <p className={styles.subtitle}>{intro}</p>}
      </div>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {message && <p className={styles.notice} role="status">{message}</p>}
      {catalog && wanted && !focused && <p className={styles.hint} role="status">The plugin you were looking for is not on sale here right now.</p>}
      {linkedToPlatform && !returned && (
        <p className={styles.hint}>You came from react-wp.com: once paid, this purchase also appears under My purchases on your react-wp.com account.</p>
      )}

      {!catalog ? <p className={styles.muted}>Loading…</p> : !products.length ? <p className={styles.hint}>Nothing is for sale yet.</p> : (
        <ul className={styles.cards}>
          {products.map((product) => (
            <li key={product.id} id={`plugin-${product.slug}`} className={product === focused ? `${styles.card} ${styles.cardFocused}` : styles.card}
              aria-current={product === focused ? 'true' : undefined}>
              <h2 className={styles.cardTitle}>{product.title}</h2>
              <span className={styles.cardMeta}>{product.category} · version {product.version}</span>
              <p className={styles.cardText}>{product.description || 'No description yet.'}</p>
              {product.kind === 'bundle' && product.items?.length ? (
                <div>
                  <strong>This bundle gives you a licence for each of:</strong>
                  <ul className={styles.bundleList}>
                    {product.items.map((item) => <li key={item.id}>{item.title} <span className={styles.muted}>({Number(item.price) > 0 ? `${usd(item.price)} alone` : 'free'})</span></li>)}
                  </ul>
                  {Number(product.items_value) > Number(onSale(product) ? product.sale_price : product.price) ? (
                    <p className={styles.hint}>You save {usd(Number(product.items_value) - Number(onSale(product) ? product.sale_price : product.price))} compared with buying them one by one.</p>
                  ) : null}
                </div>
              ) : null}
              <SellingTerms rules={product.selling_rules} />
              <div className={styles.cardFoot}>
                <span className={styles.price}>
                  {onSale(product) ? <span className={styles.was}>{usd(product.price)}</span> : null}
                  {priceLabel(product)}
                  {onSale(product) ? <span className={styles.saleTag}>Sale{product.sale_ends_at ? ` until ${new Date(product.sale_ends_at).toLocaleDateString()}` : ''}</span> : null}
                </span>
                {owned(product) ? (
                  <span className={`${styles.badge} ${styles.ready}`}>You own this</span>
                ) : user === '' ? (
                  <a className={styles.button} href={`/login?redirect=${encodeURIComponent(here)}`}>Sign in to get it</a>
                ) : Number(product.price) <= 0 ? (
                  <button type="button" className={styles.button} disabled={busy !== '' || user === null} onClick={() => claim(product)}>{busy === product.id ? 'Getting it…' : 'Get it free'}</button>
                ) : catalog.methods.length ? (
                  <Checkout
                    product={product}
                    methods={catalog.methods}
                    loyalty={catalog.loyalty || null}
                    pointsBalance={points ? Number(points.balance) : 0}
                    busy={busy}
                    disabled={busy !== '' || user === null}
                    onPay={(provider, extras) => pay(product, provider, extras)}
                  />
                ) : <span className={styles.muted}>Not available to buy yet</span>}
              </div>
            </li>
          ))}
        </ul>
      )}

      {user && points && points.settings?.enabled ? <PointsPanel points={points} onCopied={setMessage} onError={setError} /> : null}

      {user && licenses.length > 0 && (
        <section className={styles.panel} style={{ marginTop: 28 }} aria-label="My purchases">
          <h2 className={styles.panelTitle}>My purchases</h2>
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead><tr><th>Plugin</th><th>Licence key</th><th>Expires</th><th>Site</th><th /><th>Refund</th></tr></thead>
              <tbody>
                {licenses.map((license) => (
                  <tr key={license.id}>
                    <td><strong>{license.title}</strong><br /><span className={styles.muted}>version {license.version}{license.bundle ? ` · from the bundle ${license.bundle.title}` : ''}</span></td>
                    <td><code className={styles.licence}>{license.license_key}</code><br /><button type="button" className={`${styles.button} ${styles.ghost}`} onClick={() => copy(license)}>Copy</button></td>
                    <td>{license.expires_at ? new Date(license.expires_at).toLocaleDateString() : 'Never'}</td>
                    <td>{license.domain || <span className={styles.muted}>not used yet</span>}</td>
                    <td>
                      {license.status === 'active'
                        ? <button type="button" className={styles.button} disabled={busy !== ''} onClick={() => download(license)}>{busy === license.id ? 'Preparing…' : 'Download'}</button>
                        : <span className={`${styles.badge} ${styles.revoked}`}>revoked</span>}
                      {license.domain && <> <button type="button" className={`${styles.button} ${styles.ghost}`} disabled={busy !== ''} onClick={() => release(license)}>Move to another site</button></>}
                    </td>
                    <td>
                      <RefundCell
                        license={license}
                        requests={refunds.filter((row) => row.order_id === license.order_id)}
                        onDone={async (text) => { await loadLicenses(); setMessage(text); }}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className={styles.hint}>
            To use a plugin, install the ZIP from Plugins → Upload on your site and enter the licence key where the plugin asks for it.
            To ask for your money back, use <strong>Ask for a refund</strong>: the shop answers here. A full refund ends the licence.
          </p>
        </section>
      )}
    </div>
  );
}

/**
 * Paying for one plugin: an optional coupon and the buyer's points, with the total worked out by the shop (POST checkout/quote) before
 * anything is charged. The amount charged is worked out again on the server when the order opens.
 */
function Checkout({ product, methods, loyalty, pointsBalance, busy, disabled, onPay }: {
  product: StoreProduct;
  methods: StoreCatalog['methods'];
  loyalty: LoyaltySettings | null;
  pointsBalance: number;
  busy: string;
  disabled: boolean;
  onPay: (provider: string, extras: { coupon?: string; usePoints?: boolean }) => void;
}) {
  const [couponOpen, setCouponOpen] = useState(false);
  const [coupon, setCoupon] = useState('');
  const [usePoints, setUsePoints] = useState(false);
  const [quote, setQuote] = useState<OrderQuote | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const canUsePoints = Boolean(loyalty?.enabled) && pointsBalance > 0;
  const applied = quote && !quote.coupon_error ? quote.coupon_code : '';

  const check = async (nextCoupon: string, nextPoints: boolean) => {
    if (!nextCoupon.trim() && !nextPoints) { setQuote(null); setError(''); return; }
    setChecking(true);
    setError('');
    try {
      setQuote(await quoteOrder(product.id, nextCoupon.trim(), nextPoints));
    } catch (failure) {
      setQuote(null);
      setError(errorText(failure, 'The total could not be worked out.'));
    } finally {
      setChecking(false);
    }
  };
  const extras = { coupon: applied || undefined, usePoints: usePoints && Number(quote?.points_used || 0) > 0 };
  const free = quote !== null && !quote.coupon_error && Number(quote.amount) === 0;

  return (
    <div className={styles.checkout}>
      {(couponOpen || canUsePoints) && (
        <div className={styles.checkoutRow}>
          {couponOpen ? (
            <>
              <label className={styles.hint} htmlFor={`coupon-${product.id}`}>Coupon code</label>
              <input id={`coupon-${product.id}`} className={styles.input} value={coupon} maxLength={40} autoComplete="off"
                onChange={(event) => setCoupon(event.target.value.toUpperCase())}
                onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void check(coupon, usePoints); } }} />
              <button type="button" className={`${styles.button} ${styles.ghost}`} disabled={checking || !coupon.trim()} onClick={() => void check(coupon, usePoints)}>{checking ? 'Checking…' : 'Apply'}</button>
            </>
          ) : null}
          {canUsePoints ? (
            <label className={styles.check}>
              <input type="checkbox" checked={usePoints} onChange={(event) => { setUsePoints(event.target.checked); void check(applied || coupon, event.target.checked); }} />
              {' '}Use my points ({Math.floor(pointsBalance)} = {usd(Math.floor(pointsBalance) * Number(loyalty?.point_value || 0))})
            </label>
          ) : null}
        </div>
      )}
      {!couponOpen ? <button type="button" className={`${styles.button} ${styles.ghost}`} onClick={() => setCouponOpen(true)}>Have a coupon?</button> : null}
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {quote?.coupon_error ? <p className={styles.error} role="alert">{quote.coupon_error}</p> : null}
      {quote?.points_note ? <p className={styles.hint}>{quote.points_note}</p> : null}
      {quote && !quote.coupon_error ? (
        <ul className={styles.quote} aria-label="Your total">
          <li><span>Price{quote.on_sale ? ' (sale)' : ''}</span><span>{usd(quote.price)}</span></li>
          {Number(quote.discount) > 0 ? <li><span>Coupon {quote.coupon_code}</span><span>−{usd(quote.discount)}</span></li> : null}
          {Number(quote.points_used) > 0 ? <li><span>{quote.points_used} points</span><span>−{usd(quote.points_value)}</span></li> : null}
          <li className={styles.quoteTotal}><span>To pay</span><span>{usd(quote.amount)}</span></li>
          {Number(quote.points_to_earn) > 0 ? <li className={styles.muted}><span>You earn</span><span>{quote.points_to_earn} points</span></li> : null}
        </ul>
      ) : null}
      <div className={styles.methods}>
        {free ? (
          <button type="button" className={styles.button} disabled={disabled} onClick={() => onPay('free', extras)}>
            {busy.startsWith(product.id) ? 'Getting it…' : 'Get it (nothing to pay)'}
          </button>
        ) : methods.map((method) => (
          <button key={method.id} type="button" className={styles.button} disabled={disabled || checking} onClick={() => onPay(method.id, extras)}>
            {busy === `${product.id}:${method.id}` ? 'Opening…' : `Pay${quote && !quote.coupon_error ? ` ${usd(quote.amount)}` : ''} · ${method.label}`}
          </button>
        ))}
      </div>
    </div>
  );
}

const KIND_LABEL: Record<MyPoints['ledger'][number]['kind'], string> = {
  earn: 'Earned', redeem: 'Spent', release: 'Given back', reverse: 'Refund', referral: 'Referral', adjust: 'From the shop',
};

/** The signed-in buyer's points: what they are worth, the referral link, and the latest changes. */
function PointsPanel({ points, onCopied, onError }: { points: MyPoints; onCopied: (text: string) => void; onError: (text: string) => void }) {
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); onCopied('Referral link copied.'); } catch { onError('Select the link and copy it by hand.'); }
  };
  const settings = points.settings;
  return (
    <section className={styles.panel} style={{ marginTop: 28 }} aria-label="My points">
      <h2 className={styles.panelTitle}>My points</h2>
      <div className={styles.pointsStats}>
        <div><strong>{Math.floor(Number(points.balance))}</strong><span className={styles.muted}>points ({usd(points.worth)})</span></div>
        <div><strong>{Math.floor(Number(points.earned))}</strong><span className={styles.muted}>earned in total</span></div>
        <div><strong>{Math.floor(Number(points.spent))}</strong><span className={styles.muted}>spent</span></div>
      </div>
      <p className={styles.hint}>
        You earn {settings.earn_rate} point{Number(settings.earn_rate) === 1 ? '' : 's'} for every $1 you pay here. One point is worth {usd(settings.point_value)}, and
        points can pay up to {settings.max_percent}% of an order. Points spent on an order come back if it is not paid or is fully refunded.
      </p>
      {points.referral?.link ? (
        <>
          <h3 className={styles.panelTitle}>Invite someone</h3>
          <p className={styles.hint}>
            Share your link. When someone new opens the shop with it and pays for their first plugin, you get {settings.referral_points} points.
          </p>
          <div className={styles.copyRow}>
            <input className={styles.input} readOnly value={points.referral.link} aria-label="Your referral link" onFocus={(event) => event.target.select()} />
            <button type="button" className={`${styles.button} ${styles.ghost}`} onClick={() => void copy(points.referral?.link || '')}>Copy link</button>
          </div>
          <p className={styles.muted}>Referrals: {points.referral.credited} credited, {points.referral.pending} waiting for a first order.</p>
        </>
      ) : null}
      {points.ledger.length ? (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead><tr><th>Date</th><th>What</th><th>Points</th><th>Balance</th></tr></thead>
            <tbody>
              {points.ledger.slice(0, 15).map((line, index) => (
                <tr key={`${line.created_at}-${index}`}>
                  <td>{new Date(line.created_at).toLocaleDateString()}</td>
                  <td>{KIND_LABEL[line.kind] || line.kind}{line.note ? <span className={styles.muted}> · {line.note}</span> : null}</td>
                  <td>{Number(line.points) > 0 ? `+${line.points}` : line.points}</td>
                  <td>{line.balance_after}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className={styles.muted}>No points yet.</p>}
    </section>
  );
}

const REFUND_STATUS: Record<DevRefundStatus, string> = {
  requested: 'Refund asked, waiting for the shop',
  declined: 'Refund declined',
  approved: 'Refund approved, being sent',
  processing: 'Refund being sent',
  refunded: 'Refunded',
  cancelled: 'Request withdrawn',
};

/** What the seller promises: refund, support and updates, from the plugin's selling rules (the standard ones when none were chosen). */
function SellingTerms({ rules }: { rules: StoreProduct['selling_rules'] }) {
  const lines = describeRules(rules);
  const full = rules as { terms_url?: string; support_contact?: string; notes?: string } | undefined;
  return (
    <ul className={styles.terms} aria-label="Terms of sale">
      {lines.map((line) => <li key={line.key} className={line.tone === 'limited' ? styles.termLimited : undefined}><strong>{line.label}:</strong> {line.text}</li>)}
      {full?.notes ? <li>{full.notes}</li> : null}
      {full?.terms_url ? <li><a href={full.terms_url} target="_blank" rel="noreferrer noopener">Seller's terms</a></li> : null}
      {full?.support_contact ? <li>Support: {/^https?:/i.test(full.support_contact) ? <a href={full.support_contact} target="_blank" rel="noreferrer noopener">{full.support_contact}</a> : <a href={`mailto:${full.support_contact}`}>{full.support_contact}</a>}</li> : null}
    </ul>
  );
}

/** The refund column of one purchase: its latest request, the shop's answer, and "Ask for a refund" when that is possible. */
function RefundCell({ license, requests, onDone }: { license: MyLicense; requests: DevRefund[]; onDone: (message: string) => Promise<void> }) {
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState('');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const latest = requests[0];
  const open = requests.find((row) => ['requested', 'approved', 'processing'].includes(row.status));
  const declined = requests.some((row) => row.status === 'declined');
  const left = Math.round((Number(license.amount || 0) - Number(license.refunded_amount || 0)) * 100) / 100;
  // Inside the seller's refund window (28 days unless they chose another) an automatic refund needs no reason and no decision, and an
  // earlier "no" does not count. A seller who refunds on request only accepts requests inside the window; one who refunds nothing, none.
  const refundTerms = refundWindow(license.selling_rules, license.paid_at);
  const owed = refundTerms.guaranteed;
  const canAsk = license.order_status === 'paid' && left > 0 && !open && refundTerms.canAsk && (!declined || owed);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await askForRefund(license.order_id, reason.trim(), amount.trim() ? Number(amount) : null);
      setAsking(false);
      await onDone(result.automatic
        ? (result.sent ? `Refunded automatically (within ${refundTerms.days} days of your payment). It shows on your statement within a few days.` : `Your refund was approved automatically (within ${refundTerms.days} days of your payment). The shop sends it back by hand, which can take a few days.`)
        : 'Your refund request was sent to the shop. The answer appears here.');
    } catch (submitError) {
      setError(errorText(submitError, 'Could not send the request.'));
    } finally {
      setBusy(false);
    }
  };

  const withdraw = async () => {
    if (!open || !window.confirm('Withdraw your refund request?')) return;
    setBusy(true);
    setError('');
    try {
      await withdrawRefund(open.id);
      await onDone('Your refund request was withdrawn.');
    } catch (withdrawError) {
      setError(errorText(withdrawError, 'Could not withdraw the request.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {latest && (
        <p className={styles.hint}>
          {REFUND_STATUS[latest.status]} ({`$${Number(latest.amount).toFixed(2)}`})
          {latest.owner_note ? `. The shop: ${latest.owner_note}` : ''}
          {latest.status === 'refunded' && latest.payout_reference ? `. Reference: ${latest.payout_reference}` : ''}
          {latest.status === 'approved' && license.provider === 'nowpayments' ? '. USDT is sent back by hand, so it can take a few days.' : ''}
        </p>
      )}
      {latest?.status === 'declined' && latest.appealable && (
        <p className={styles.hint}>
          Not happy with this answer? This plugin is sold through the react-wp.com marketplace, whose owner can review the decision and
          rule on it. <a href="https://www.react-wp.com/dashboard?tab=messages" target="_blank" rel="noreferrer noopener">Sign in at react-wp.com</a>:
          the declined request is under <strong>Messages</strong>, with <strong>Escalate to marketplace owner</strong>. If you do not see it, first add
          this purchase under <strong>My purchases → Claim licence key</strong> with the key above.
        </p>
      )}
      {open?.status === 'requested' && (
        <button type="button" className={`${styles.button} ${styles.ghost}`} disabled={busy} onClick={() => void withdraw()}>Withdraw</button>
      )}
      {canAsk && (asking ? (
        <form onSubmit={submit}>
          {owed && <p className={styles.hint}>Within {refundTerms.days} days of your payment: you get your money back without discussion.</p>}
          <label className={styles.hint} htmlFor={`why-${license.id}`}>{owed ? 'Why (optional; the shop reads it)' : 'Why do you want a refund? The shop reads this.'}</label>
          <textarea id={`why-${license.id}`} className={styles.textarea} rows={3} maxLength={2000} value={reason} disabled={busy} onChange={(event) => setReason(event.target.value)} />
          <label className={styles.hint} htmlFor={`amt-${license.id}`}>Amount (empty = all ${left.toFixed(2)})</label>
          <input id={`amt-${license.id}`} className={styles.input} type="number" min="0.01" max={left} step="0.01" value={amount} disabled={busy} onChange={(event) => setAmount(event.target.value)} />
          <p className={styles.hint}>A full refund ends this licence: the key stops working.</p>
          <button type="submit" className={styles.button} disabled={busy || (!owed && reason.trim().length < 10)}>{busy ? 'Sending…' : owed ? 'Refund me' : 'Send'}</button>{' '}
          <button type="button" className={`${styles.button} ${styles.ghost}`} disabled={busy} onClick={() => setAsking(false)}>Cancel</button>
        </form>
      ) : (
        <button type="button" className={`${styles.button} ${styles.ghost}`} onClick={() => setAsking(true)}>Ask for a refund</button>
      ))}
    </div>
  );
}
