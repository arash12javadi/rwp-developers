import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { adjustPoints, deleteCoupon, listCoupons, listProducts, loyaltyOverview, saveCoupon, saveLoyalty } from '../lib/api';
import type { DevCoupon, DevProduct, LoyaltyOverview, LoyaltySettings } from '../lib/types';
import styles from '../developers.module.css';

const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);
const usd = (value: number) => `$${Number(value || 0).toFixed(2)}`;
const when = (value: string | null | undefined) => (value ? new Date(value).toLocaleString() : '—');
const toLocalInput = (iso?: string | null) => {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const fromLocalInput = (value: string) => (value ? new Date(value).toISOString() : null);
const nonce = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

const EMPTY: CouponForm = { id: '', code: '', kind: 'percent', amount: '', product_ids: [], min_total: '', max_uses: '', per_user_limit: '1', starts_at: '', ends_at: '', active: true, note: '' };
interface CouponForm {
  id: string; code: string; kind: 'percent' | 'fixed'; amount: string; product_ids: string[]; min_total: string; max_uses: string;
  per_user_limit: string; starts_at: string; ends_at: string; active: boolean; note: string;
}
const formOf = (coupon: DevCoupon): CouponForm => ({
  id: coupon.id, code: coupon.code, kind: coupon.kind, amount: String(coupon.amount), product_ids: coupon.product_ids || [],
  min_total: Number(coupon.min_total) > 0 ? String(coupon.min_total) : '', max_uses: coupon.max_uses ? String(coupon.max_uses) : '',
  per_user_limit: coupon.per_user_limit ? String(coupon.per_user_limit) : '', starts_at: toLocalInput(coupon.starts_at), ends_at: toLocalInput(coupon.ends_at),
  active: coupon.active, note: coupon.note || '',
});
const couponLabel = (coupon: DevCoupon) => (coupon.kind === 'percent' ? `${Number(coupon.amount)}% off` : `${usd(coupon.amount)} off`);

/** Coupons: codes buyers type at checkout. Every rule is checked again by the database when an order opens. */
function Coupons() {
  const [coupons, setCoupons] = useState<DevCoupon[] | null>(null);
  const [products, setProducts] = useState<DevProduct[]>([]);
  const [form, setForm] = useState<CouponForm | null>(null);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(() => {
    listCoupons().then(setCoupons).catch((failure: unknown) => { setCoupons([]); setError(errorText(failure, 'Could not load the coupons.')); });
    listProducts().then((rows) => setProducts(rows.filter((row) => !row.managed_by))).catch(() => setProducts([]));
  }, []);
  useEffect(() => { load(); }, [load]);

  const set = <K extends keyof CouponForm>(key: K, value: CouponForm[K]) => setForm((current) => (current ? { ...current, [key]: value } : current));

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!form) return;
    setBusy('save');
    setError('');
    setMessage('');
    try {
      await saveCoupon({
        ...(form.id ? { id: form.id } : {}),
        code: form.code, kind: form.kind, amount: Number(form.amount), product_ids: form.product_ids,
        min_total: form.min_total ? Number(form.min_total) : 0,
        max_uses: form.max_uses ? Number(form.max_uses) : null,
        per_user_limit: form.per_user_limit ? Number(form.per_user_limit) : undefined,
        starts_at: fromLocalInput(form.starts_at), ends_at: fromLocalInput(form.ends_at), active: form.active, note: form.note,
      });
      setMessage(`Coupon ${form.code.toUpperCase()} was saved.`);
      setForm(null);
      load();
    } catch (failure) {
      setError(errorText(failure, 'Could not save the coupon.'));
    } finally {
      setBusy('');
    }
  };

  const remove = async (coupon: DevCoupon) => {
    if (!window.confirm(`Delete coupon ${coupon.code}? A coupon that was used is switched off instead, so past orders still name it.`)) return;
    setBusy(coupon.id);
    setError('');
    setMessage('');
    try {
      const result = await deleteCoupon(coupon.id);
      setMessage(result.deleted ? `Coupon ${coupon.code} was deleted.` : `Coupon ${coupon.code} was used, so it was switched off instead.`);
      load();
    } catch (failure) {
      setError(errorText(failure, 'Could not delete the coupon.'));
    } finally {
      setBusy('');
    }
  };

  return (
    <section className={styles.panel} aria-label="Coupons">
      <h3 className={styles.panelTitle}>Coupons</h3>
      <p className={styles.hint}>
        A code a buyer types at checkout for money off. It works on the price the shop shows (a sale price included). If a coupon leaves less than $0.50 to
        pay, the order is free and no payment page opens.
      </p>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {message && <p className={styles.notice} role="status">{message}</p>}
      {!form && <button type="button" className={styles.button} onClick={() => { setForm({ ...EMPTY }); setMessage(''); }}>New coupon</button>}

      {form && (
        <form className={styles.rulesBox} onSubmit={save}>
          <div className={styles.row}>
            <div className={styles.field} style={{ flex: '1 1 160px' }}>
              <label htmlFor="coupon-code">Code</label>
              <input id="coupon-code" className={styles.input} value={form.code} required maxLength={32} spellCheck={false} placeholder="SPRING25"
                onChange={(event) => set('code', event.target.value.toUpperCase())} />
            </div>
            <div className={styles.field} style={{ flex: '0 1 160px' }}>
              <label htmlFor="coupon-kind">Type</label>
              <select id="coupon-kind" className={styles.input} value={form.kind} onChange={(event) => set('kind', event.target.value === 'fixed' ? 'fixed' : 'percent')}>
                <option value="percent">Percentage off</option>
                <option value="fixed">Amount off (USD)</option>
              </select>
            </div>
            <div className={styles.field} style={{ flex: '0 1 120px' }}>
              <label htmlFor="coupon-amount">{form.kind === 'percent' ? 'Percent' : 'Amount (USD)'}</label>
              <input id="coupon-amount" className={styles.input} type="number" min="0.01" max={form.kind === 'percent' ? 100 : undefined} step="0.01" required value={form.amount}
                onChange={(event) => set('amount', event.target.value)} />
            </div>
            <div className={styles.field} style={{ flex: '0 1 150px' }}>
              <label htmlFor="coupon-min">Lowest price it works on</label>
              <input id="coupon-min" className={styles.input} type="number" min="0" step="0.01" placeholder="Any" value={form.min_total} onChange={(event) => set('min_total', event.target.value)} />
            </div>
          </div>
          <div className={styles.row}>
            <div className={styles.field} style={{ flex: '0 1 150px' }}>
              <label htmlFor="coupon-max">Uses in total</label>
              <input id="coupon-max" className={styles.input} type="number" min="1" step="1" placeholder="No limit" value={form.max_uses} onChange={(event) => set('max_uses', event.target.value)} />
            </div>
            <div className={styles.field} style={{ flex: '0 1 150px' }}>
              <label htmlFor="coupon-per">Uses per buyer</label>
              <input id="coupon-per" className={styles.input} type="number" min="1" step="1" placeholder="1" max="1000" value={form.per_user_limit} onChange={(event) => set('per_user_limit', event.target.value)} />
            </div>
            <div className={styles.field} style={{ flex: '0 1 210px' }}>
              <label htmlFor="coupon-start">Starts</label>
              <input id="coupon-start" className={styles.input} type="datetime-local" value={form.starts_at} onChange={(event) => set('starts_at', event.target.value)} />
            </div>
            <div className={styles.field} style={{ flex: '0 1 210px' }}>
              <label htmlFor="coupon-end">Ends</label>
              <input id="coupon-end" className={styles.input} type="datetime-local" value={form.ends_at} onChange={(event) => set('ends_at', event.target.value)} />
            </div>
          </div>
          <fieldset className={styles.rulesBox}>
            <legend className={styles.rulesTitle}>Works on</legend>
            <p className={styles.hint}>Tick nothing for every plugin and bundle in the shop.</p>
            {products.map((product) => (
              <label key={product.id} className={styles.check} style={{ display: 'block' }}>
                <input type="checkbox" checked={form.product_ids.includes(product.id)}
                  onChange={(event) => set('product_ids', event.target.checked ? [...form.product_ids, product.id] : form.product_ids.filter((id) => id !== product.id))} />
                {' '}{product.title} <span className={styles.muted}>({product.kind === 'bundle' ? 'bundle' : product.slug})</span>
              </label>
            ))}
          </fieldset>
          <div className={styles.field}>
            <label htmlFor="coupon-note">Note (only you see it)</label>
            <input id="coupon-note" className={styles.input} maxLength={300} value={form.note} onChange={(event) => set('note', event.target.value)} />
          </div>
          <label className={styles.check}>
            <input type="checkbox" checked={form.active} onChange={(event) => set('active', event.target.checked)} />
            <span>Active (buyers can use it)</span>
          </label>
          <div className={styles.row}>
            <button type="submit" className={styles.button} disabled={busy !== ''}>{busy === 'save' ? 'Saving…' : 'Save coupon'}</button>
            <button type="button" className={`${styles.button} ${styles.ghost}`} disabled={busy !== ''} onClick={() => setForm(null)}>Cancel</button>
          </div>
        </form>
      )}

      {coupons === null ? <p className={styles.muted}>Loading…</p> : coupons.length === 0 ? <p className={styles.muted}>No coupons yet.</p> : (
        <div className={styles.tableWrap} style={{ marginTop: 12 }}>
          <table className={styles.table}>
            <thead><tr><th>Code</th><th>Gives</th><th>Used</th><th>Valid</th><th>Status</th><th /></tr></thead>
            <tbody>
              {coupons.map((coupon) => (
                <tr key={coupon.id}>
                  <td><strong>{coupon.code}</strong>{coupon.note ? <><br /><span className={styles.muted}>{coupon.note}</span></> : null}</td>
                  <td>{couponLabel(coupon)}{coupon.product_ids?.length ? ` · ${coupon.product_ids.length} item${coupon.product_ids.length === 1 ? '' : 's'}` : ' · everything'}{Number(coupon.min_total) > 0 ? ` · from ${usd(coupon.min_total)}` : ''}</td>
                  <td>{coupon.uses || 0}{coupon.max_uses ? ` of ${coupon.max_uses}` : ''}<br /><span className={styles.muted}>{usd(coupon.discount_given || 0)} given</span></td>
                  <td>{coupon.starts_at ? `from ${when(coupon.starts_at)}` : 'now'}<br /><span className={styles.muted}>{coupon.ends_at ? `until ${when(coupon.ends_at)}` : 'no end'}</span></td>
                  <td><span className={`${styles.badge} ${coupon.active ? styles.published : styles.archived}`}>{coupon.active ? 'active' : 'off'}</span></td>
                  <td>
                    <div className={styles.methods}>
                      <button type="button" className={`${styles.button} ${styles.ghost}`} disabled={busy !== ''} onClick={() => { setForm(formOf(coupon)); setMessage(''); }}>Edit</button>
                      <button type="button" className={`${styles.button} ${styles.danger}`} disabled={busy !== ''} onClick={() => void remove(coupon)}>{busy === coupon.id ? 'Deleting…' : 'Delete'}</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const KIND: Record<string, string> = { earn: 'Earned', redeem: 'Spent', release: 'Given back', reverse: 'Refund', referral: 'Referral', adjust: 'Adjusted' };

/** Loyalty points: the switch and rates, every buyer's balance, the history, referrals, and a by-hand adjustment. */
function Points() {
  const [overview, setOverview] = useState<LoyaltyOverview | null>(null);
  const [settings, setSettings] = useState<LoyaltySettings | null>(null);
  const [who, setWho] = useState('');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(() => {
    loyaltyOverview().then((answer) => { setOverview(answer); setSettings(answer.settings); })
      .catch((failure: unknown) => setError(errorText(failure, 'Could not load the points.')));
  }, []);
  useEffect(() => { load(); }, [load]);

  const set = <K extends keyof LoyaltySettings>(key: K, value: LoyaltySettings[K]) => setSettings((current) => (current ? { ...current, [key]: value } : current));

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!settings) return;
    setBusy('save');
    setError('');
    setMessage('');
    try {
      await saveLoyalty(settings);
      setMessage('Points settings saved.');
      load();
    } catch (failure) {
      setError(errorText(failure, 'Could not save the settings.'));
    } finally {
      setBusy('');
    }
  };

  const adjust = async (event: FormEvent) => {
    event.preventDefault();
    setBusy('adjust');
    setError('');
    setMessage('');
    try {
      const result = await adjustPoints({ user_id: who, points: Number(amount), note, nonce: nonce() });
      setMessage(`Done. Their balance is now ${result.line?.balance_after ?? '—'} points.`);
      setAmount('');
      setNote('');
      load();
    } catch (failure) {
      setError(errorText(failure, 'Could not change the points.'));
    } finally {
      setBusy('');
    }
  };

  if (!overview || !settings) return <section className={styles.panel}>{error ? <p className={styles.error} role="alert">{error}</p> : <p className={styles.muted}>Loading…</p>}</section>;

  return (
    <>
      <section className={styles.panel} aria-label="Loyalty points">
        <h3 className={styles.panelTitle}>Loyalty points</h3>
        <p className={styles.hint}>
          Buyers earn points for what they pay and spend them on later orders. Points are given when an order is paid, and taken back if it is fully refunded;
          points spent on an order that is never paid come back after 48 hours.
        </p>
        {error && <p className={styles.error} role="alert">{error}</p>}
        {message && <p className={styles.notice} role="status">{message}</p>}
        <div className={styles.pointsStats}>
          <div><strong>{overview.totals.outstanding}</strong><span className={styles.muted}>points held by buyers ({usd(overview.totals.outstanding_value)})</span></div>
          <div><strong>{overview.totals.earned}</strong><span className={styles.muted}>earned in total</span></div>
          <div><strong>{overview.totals.spent}</strong><span className={styles.muted}>spent</span></div>
        </div>
        <form onSubmit={save}>
          <label className={styles.check}>
            <input type="checkbox" checked={settings.enabled} onChange={(event) => set('enabled', event.target.checked)} />
            <span><strong>Give and take points in my shop</strong></span>
          </label>
          <div className={styles.row}>
            <div className={styles.field} style={{ flex: '0 1 170px' }}>
              <label htmlFor="loyalty-earn">Points per $1 paid</label>
              <input id="loyalty-earn" className={styles.input} type="number" min="0" max="100" step="0.1" value={settings.earn_rate} onChange={(event) => set('earn_rate', Number(event.target.value))} />
            </div>
            <div className={styles.field} style={{ flex: '0 1 170px' }}>
              <label htmlFor="loyalty-value">One point is worth (USD)</label>
              <input id="loyalty-value" className={styles.input} type="number" min="0.001" max="10" step="0.001" value={settings.point_value} onChange={(event) => set('point_value', Number(event.target.value))} />
            </div>
            <div className={styles.field} style={{ flex: '0 1 190px' }}>
              <label htmlFor="loyalty-max">Points pay at most (% of an order)</label>
              <input id="loyalty-max" className={styles.input} type="number" min="1" max="100" step="1" value={settings.max_percent} onChange={(event) => set('max_percent', Number(event.target.value))} />
            </div>
          </div>
          <p className={styles.hint}>
            With these numbers a buyer who pays $10 earns {Math.floor(10 * Number(settings.earn_rate || 0))} points, worth {usd(Math.floor(10 * Number(settings.earn_rate || 0)) * Number(settings.point_value || 0))}.
            Card payments keep at least $0.50 to pay, so points never bring a paid order below that.
          </p>
          <label className={styles.check}>
            <input type="checkbox" checked={settings.referral_enabled} onChange={(event) => set('referral_enabled', event.target.checked)} />
            <span>Referrals: each buyer gets a link; when someone new opens the shop with it and pays for their first order, the buyer who shared it gets points.</span>
          </label>
          <div className={styles.field} style={{ maxWidth: 220 }}>
            <label htmlFor="loyalty-ref">Points for a referral</label>
            <input id="loyalty-ref" className={styles.input} type="number" min="0" max="100000" step="1" value={settings.referral_points} disabled={!settings.referral_enabled}
              onChange={(event) => set('referral_points', Number(event.target.value))} />
          </div>
          <button type="submit" className={styles.button} disabled={busy !== ''}>{busy === 'save' ? 'Saving…' : 'Save points settings'}</button>
        </form>
      </section>

      <section className={styles.panel} aria-label="Give or take points">
        <h3 className={styles.panelTitle}>Give or take points</h3>
        <form onSubmit={adjust}>
          <div className={styles.row}>
            <div className={styles.field} style={{ flex: '1 1 220px' }}>
              <label htmlFor="adjust-who">Buyer</label>
              <select id="adjust-who" className={styles.input} value={who} required onChange={(event) => setWho(event.target.value)}>
                <option value="">Choose a buyer…</option>
                {overview.buyers.map((buyer) => <option key={buyer.id} value={buyer.id}>{buyer.name}</option>)}
              </select>
            </div>
            <div className={styles.field} style={{ flex: '0 1 140px' }}>
              <label htmlFor="adjust-points">Points (− to take)</label>
              <input id="adjust-points" className={styles.input} type="number" step="1" required value={amount} onChange={(event) => setAmount(event.target.value)} />
            </div>
            <div className={styles.field} style={{ flex: '2 1 260px' }}>
              <label htmlFor="adjust-note">Reason (the buyer sees it)</label>
              <input id="adjust-note" className={styles.input} maxLength={500} required value={note} onChange={(event) => setNote(event.target.value)} />
            </div>
          </div>
          <button type="submit" className={styles.button} disabled={busy !== '' || !who || !amount}>{busy === 'adjust' ? 'Saving…' : 'Change points'}</button>
          <p className={styles.hint}>Points cannot go below zero. Every change is kept in the history below.</p>
        </form>
      </section>

      <section className={styles.panel} aria-label="Balances and history">
        <h3 className={styles.panelTitle}>Balances</h3>
        {overview.accounts.length === 0 ? <p className={styles.muted}>No buyer has points yet.</p> : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead><tr><th>Buyer</th><th>Points</th><th>Earned</th><th>Spent</th><th>Last change</th></tr></thead>
              <tbody>{overview.accounts.map((row) => <tr key={row.user_id}><td>{row.name}</td><td>{row.balance}</td><td>{row.earned}</td><td>{row.spent}</td><td>{when(row.updated_at)}</td></tr>)}</tbody>
            </table>
          </div>
        )}
        <h3 className={styles.panelTitle} style={{ marginTop: 16 }}>History</h3>
        {overview.ledger.length === 0 ? <p className={styles.muted}>Nothing yet.</p> : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead><tr><th>When</th><th>Buyer</th><th>What</th><th>Points</th><th>Balance</th></tr></thead>
              <tbody>
                {overview.ledger.map((line, index) => (
                  <tr key={line.id || index}>
                    <td>{when(line.created_at)}</td><td>{line.name}</td>
                    <td>{KIND[line.kind] || line.kind}{line.note ? <span className={styles.muted}> · {line.note}</span> : null}</td>
                    <td>{Number(line.points) > 0 ? `+${line.points}` : line.points}</td><td>{line.balance_after}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <h3 className={styles.panelTitle} style={{ marginTop: 16 }}>Referrals</h3>
        {overview.referrals.length === 0 ? <p className={styles.muted}>No referrals yet.</p> : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead><tr><th>When</th><th>New buyer</th><th>Referred by</th><th>Status</th></tr></thead>
              <tbody>
                {overview.referrals.map((row) => (
                  <tr key={row.referred_id}>
                    <td>{when(row.created_at)}</td><td>{row.referred_name}</td><td>{row.referrer_name}</td>
                    <td>{row.status === 'credited' ? `credited (${row.points} points)` : row.status === 'refused' ? `refused${row.reason ? `: ${row.reason}` : ''}` : 'waiting for a first paid order'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

/** Developers → Coupons & points. */
export default function CouponsAdmin() {
  const [tab, setTab] = useState<'coupons' | 'points'>('coupons');
  return (
    <div className={styles.wrap}>
      <h2 className={styles.title}>Coupons &amp; points</h2>
      <p className={styles.subtitle}>
        Discounts for your shop: coupon codes, loyalty points buyers earn and spend, and referral points. Sale prices are set on each plugin under Your plugins.
      </p>
      <div className={styles.tabs}>
        <button type="button" className={tab === 'coupons' ? styles.button : `${styles.button} ${styles.ghost}`} onClick={() => setTab('coupons')}>Coupons</button>
        <button type="button" className={tab === 'points' ? styles.button : `${styles.button} ${styles.ghost}`} onClick={() => setTab('points')}>Points &amp; referrals</button>
      </div>
      {tab === 'coupons' ? <Coupons /> : <Points />}
    </div>
  );
}
