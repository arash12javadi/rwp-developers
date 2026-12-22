import { useCallback, useEffect, useRef, useState, type ComponentType, type FormEvent } from 'react';
import { applyFilters } from '../../../src/core/hooks';
import {
  adminStatus, deleteProduct, importRelease, listingOverview, listProducts, listVersions, saveMarketplaceBundle, saveProduct, sendListing, setVersionStatus, stopListing,
  syncMarketplace, uploadVersion, verifyStored,
} from '../lib/api';
import PluginTagPicker from '../../../src/components/PluginTagPicker';
import MediaManager from '../../../src/components/MediaManager';
import type { DevListing, DevProduct, DevVersion, ImportResult, ListingOverview, UploadResult, VetReportShape } from '../lib/types';
import { readyToSell } from '../lib/readiness';
import { normalizeRules, type SellingRules } from '../lib/sellingRules.mjs';
import SellingRulesEditor from './SellingRulesEditor';
import styles from '../developers.module.css';

const CATEGORIES = ['utility', 'commerce', 'marketing', 'seo', 'media', 'developer', 'integration'];

/** An ISO moment as a datetime-local value (the owner's own clock), and back. */
const toLocalInput = (iso?: string | null) => {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const fromLocalInput = (value: string) => (value ? new Date(value).toISOString() : null);

/** Plugins a bundle may hold: this shop's own plugins (not other bundles, not Marketplace mirrors). */
const bundleable = (products: DevProduct[], selfId = '') =>
  products.filter((product) => (product.kind || 'plugin') === 'plugin' && !product.managed_by && product.id !== selfId);

/** The owner's Marketplace plugins that can go in a Marketplace bundle (live and paid); SQL checks the rest. */
const marketplaceSold = (products: DevProduct[]) => products.filter((product) => product.managed_by === 'marketplace' && (product.kind || 'plugin') === 'plugin' && product.status === 'published' && Number(product.price) > 0);

/** Tick 2 to 20 plugins; their prices add up to what a buyer would pay one by one. */
function BundlePicker({ products, market = [], value, onChange, disabled, idPrefix }: {
  products: DevProduct[];
  market?: DevProduct[];
  value: string[];
  onChange: (next: string[]) => void;
  disabled: boolean;
  idPrefix: string;
}) {
  const all = [...products, ...market];
  const chosen = all.filter((product) => value.includes(product.id));
  const total = chosen.reduce((sum, product) => sum + Number(product.price || 0), 0);
  const fromMarket = market.some((product) => value.includes(product.id));
  const fromShop = products.some((product) => value.includes(product.id));
  if (!all.length) return <p className={styles.hint}>Create two or more plugins first: a bundle sells plugins you already have.</p>;
  const box = (product: DevProduct, blocked: boolean) => (
    <label key={product.id} className={styles.check} htmlFor={`${idPrefix}-${product.id}`} style={{ display: 'block' }}>
      <input
        id={`${idPrefix}-${product.id}`}
        type="checkbox"
        checked={value.includes(product.id)}
        disabled={blocked}
        onChange={(event) => onChange(event.target.checked ? [...value, product.id] : value.filter((id) => id !== product.id))}
      />
      {' '}{product.title} <span className={styles.muted}>({product.slug} · {price(product.price)}{product.status !== 'published' ? ` · ${product.status}` : ''})</span>
    </label>
  );
  return (
    <fieldset className={styles.rulesBox} disabled={disabled}>
      <legend className={styles.rulesTitle}>Plugins in this bundle (2 to 20)</legend>
      {market.length ? <p className={styles.hint}><strong>Sold by the Marketplace</strong> (the bundle is sold there too)</p> : null}
      {market.map((product) => box(product, fromShop))}
      {market.length && products.length ? <p className={styles.hint}><strong>Sold by your shop</strong></p> : null}
      {products.map((product) => box(product, fromMarket))}
      {market.length && products.length ? <p className={styles.hint}>One bundle holds plugins from one of these two groups, not both.</p> : null}
      <p className={styles.hint}>
        {chosen.length} chosen · {price(total)} one by one. The buyer gets one licence for each plugin.
        The bundle can go on sale only while every plugin in it is on sale.
      </p>
    </fieldset>
  );
}

/** A lower price, optionally for a window of time. Empty = no sale. */
function SaleFields({ idPrefix, sale, starts, ends, onSale, onStarts, onEnds, disabled }: {
  idPrefix: string; sale: string; starts: string; ends: string;
  onSale: (value: string) => void; onStarts: (value: string) => void; onEnds: (value: string) => void; disabled: boolean;
}) {
  return (
    <div className={styles.row}>
      <div className={styles.field} style={{ flex: '0 1 150px' }}>
        <label htmlFor={`${idPrefix}-sale`}>Sale price (USD)</label>
        <input id={`${idPrefix}-sale`} className={styles.input} type="number" min="0" step="0.01" value={sale} placeholder="No sale" disabled={disabled} onChange={(event) => onSale(event.target.value)} />
      </div>
      <div className={styles.field} style={{ flex: '0 1 210px' }}>
        <label htmlFor={`${idPrefix}-sale-start`}>Sale starts</label>
        <input id={`${idPrefix}-sale-start`} className={styles.input} type="datetime-local" value={starts} disabled={disabled || !sale} onChange={(event) => onStarts(event.target.value)} />
      </div>
      <div className={styles.field} style={{ flex: '0 1 210px' }}>
        <label htmlFor={`${idPrefix}-sale-end`}>Sale ends</label>
        <input id={`${idPrefix}-sale-end`} className={styles.input} type="datetime-local" value={ends} disabled={disabled || !sale} onChange={(event) => onEnds(event.target.value)} />
      </div>
      <p className={styles.hint} style={{ flex: '1 1 100%' }}>
        Leave the dates empty for a sale that runs until you clear it. The shop shows the old price crossed out; the order is charged at the sale price.
      </p>
    </div>
  );
}
const SIX_HOURS =6 * 60 * 60 * 1000;
const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);
const when = (value: string | null) => (value ? new Date(value).toLocaleString() : '—');
const price = (value: number) => (Number(value) > 0 ? `$${Number(value).toFixed(2)}` : 'Free');
/** What the marketplace's `rwp_developers_marketplace_manage` component takes (rwp-plugin-marketplace/admin/DeveloperManage.tsx). */
interface MarketplaceManageProps { pluginId?: string | null; slug: string; onClose: () => void; onChanged: () => void }
const sizeLabel = (bytes: number) => (bytes > 0 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : '—');
const PAYMENTS_HREF = '/admin?section=rwp-developers&tab=payments';

/**
 * Whether a buyer could pay right now: a payment method with all its credentials, and the licence key pair.
 * `null` while unknown (still loading, or the status could not be read); the server checks again on save.
 */
function useReadyToSell(): boolean | null {
  const [ready, setReady] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    adminStatus()
      .then((status) => {
        if (!alive) return;
        setReady(readyToSell(status));
      })
      .catch(() => { if (alive) setReady(null); });
    return () => { alive = false; };
  }, []);
  return ready;
}

function Findings({ report }: { report?: VetReportShape }) {
  const bad = (report?.checks || []).filter((check) => !check.ok);
  const flags = report?.flags || [];
  if (!bad.length && !flags.length) return <p className={styles.hint}>The scan found nothing.</p>;
  return (
    <ul className={styles.findings}>
      {bad.map((check) => <li key={check.name}><strong>{check.name}</strong> — {check.detail}</li>)}
      {flags.filter((flag) => !bad.some((check) => flag.includes(check.name))).slice(0, 8).map((flag) => <li key={flag}>{flag}</li>)}
    </ul>
  );
}

/** Versions of one plugin: upload a ZIP, import a GitHub release, publish, withdraw, check the stored copy. */
function VersionsPanel({ product, onChanged }: { product: DevProduct; onChanged: () => void }) {
  const [versions, setVersions] = useState<DevVersion[] | null>(null);
  const [version, setVersion] = useState('');
  const [changelog, setChangelog] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [fileKey, setFileKey] = useState(0);
  const [accept, setAccept] = useState(false);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [last, setLast] = useState<UploadResult | ImportResult | null>(null);

  const load = useCallback(() => {
    listVersions(product.id).then(setVersions).catch((loadError: unknown) => { setVersions([]); setError(errorText(loadError, 'Could not load the versions.')); });
  }, [product.id]);
  useEffect(() => { load(); }, [load, product.current_version]);

  const upload = async (event: FormEvent) => {
    event.preventDefault();
    if (!file) { setError('Choose the plugin ZIP first.'); return; }
    setBusy('upload');
    setError('');
    setMessage('');
    setLast(null);
    try {
      const result = await uploadVersion({ productId: product.id, version: version.trim(), changelog, file, acceptFindings: accept });
      setLast(result);
      setMessage(result.held
        ? `${result.version} was stored but is held back: the scan found something to read. Publish it below once you are happy with it.`
        : `${result.version} is published${result.current ? ' and is now the version your shop offers.' : '.'}`);
      setFile(null);
      setFileKey((key) => key + 1);
      setVersion('');
      setChangelog('');
      load();
      onChanged();
    } catch (uploadError) {
      setError(errorText(uploadError, 'The upload failed.'));
    } finally {
      setBusy('');
    }
  };

  const decide = async (entry: DevVersion, status: 'published' | 'withdrawn') => {
    setBusy(`${status}:${entry.id}`);
    setError('');
    setMessage('');
    try {
      const result = await setVersionStatus(entry.id, status);
      setMessage(status === 'published'
        ? `${entry.version} is published. Your shop now offers ${result.current_version || 'nothing'}.`
        : `${entry.version} was withdrawn. Your shop now offers ${result.current_version || 'nothing'}.`);
      load();
      onChanged();
    } catch (decisionError) {
      setError(errorText(decisionError, 'Could not change that version.'));
    } finally {
      setBusy('');
    }
  };

  const verify = async (entry: DevVersion) => {
    setBusy(`verify:${entry.id}`);
    setError('');
    setMessage('');
    try {
      const result = await verifyStored(entry.id);
      if (result.ok) setMessage(`${entry.version}: the stored file matches its recorded checksum.`);
      else setError(`${entry.version}: the stored file does NOT match its recorded checksum. Upload the version again.`);
    } catch (verifyError) {
      setError(errorText(verifyError, 'Could not read the stored file.'));
    } finally {
      setBusy('');
    }
  };

  return (
    <div>
      <h4 className={styles.panelTitle}>Versions</h4>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {message && <p className={styles.notice} role="status">{message}</p>}

      <form onSubmit={upload}>
        <div className={styles.row}>
          <div className={styles.field} style={{ flex: '0 1 140px' }}>
            <label htmlFor={`ver-${product.id}`}>Version</label>
            <input id={`ver-${product.id}`} className={styles.input} value={version} disabled={busy !== ''} placeholder="1.0.1" onChange={(event) => setVersion(event.target.value)} />
          </div>
          <div className={styles.field} style={{ flex: '2 1 260px' }}>
            <label htmlFor={`zip-${product.id}`}>Plugin package (.zip)</label>
            <input key={fileKey} id={`zip-${product.id}`} className={styles.input} type="file" accept=".zip" disabled={busy !== ''} onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
          </div>
        </div>
        <div className={styles.field}>
          <label htmlFor={`log-${product.id}`}>What changed</label>
          <textarea id={`log-${product.id}`} className={styles.textarea} rows={2} value={changelog} disabled={busy !== ''} onChange={(event) => setChangelog(event.target.value)} />
        </div>
        <label className={styles.check}>
          <input type="checkbox" checked={accept} disabled={busy !== ''} onChange={(event) => setAccept(event.target.checked)} />
          <span>Publish even if the scan finds something to read (network calls, storage access). A blocking problem is never published.</span>
        </label>
        <p className={styles.hint}>
          The version has to match <code>version</code> in the ZIP&rsquo;s <code>manifest.json</code>, and its <code>id</code> has to be <code>{product.slug}</code>.
          Packages over about 4 MB cannot go through a Vercel function: use a GitHub release for larger plugins.
        </p>
        <button type="submit" className={styles.button} disabled={busy !== ''}>{busy === 'upload' ? 'Scanning and storing…' : 'Scan and upload'}</button>
      </form>
      {last?.report && (last.severity !== 'clean') && (
        <div className={styles.warn}><strong>Scan report ({last.severity})</strong><Findings report={last.report} /></div>
      )}

      {!versions ? <p className={styles.muted}>Loading versions…</p> : !versions.length ? <p className={styles.hint}>No version uploaded yet.</p> : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead><tr><th>Version</th><th>Status</th><th>Source</th><th>Size</th><th>Uploaded</th><th>Actions</th></tr></thead>
            <tbody>
              {versions.map((entry) => (
                <tr key={entry.id}>
                  <td>
                    <strong>{entry.version}</strong>{entry.version === product.current_version && <> <span className={`${styles.badge} ${styles.ready}`}>offered</span></>}
                    {entry.changelog && <><br /><span className={styles.muted}>{entry.changelog.slice(0, 160)}</span></>}
                    {entry.status === 'held' && <details><summary>Scan report</summary><Findings report={entry.vet_report} /></details>}
                    <br /><code title={entry.sha256}>{entry.sha256.slice(0, 12)}</code>
                  </td>
                  <td><span className={`${styles.badge} ${styles[entry.status]}`}>{entry.status}</span></td>
                  <td>{entry.source === 'github' ? 'GitHub release' : 'ZIP upload'}</td>
                  <td>{sizeLabel(entry.size)}</td>
                  <td>{when(entry.created_at)}</td>
                  <td>
                    {entry.status !== 'published' && (
                      <button type="button" className={styles.button} disabled={busy !== ''} onClick={() => decide(entry, 'published')}>Publish</button>
                    )}{' '}
                    {entry.status !== 'withdrawn' && (
                      <button type="button" className={`${styles.button} ${styles.ghost}`} disabled={busy !== ''} onClick={() => decide(entry, 'withdrawn')}>Withdraw</button>
                    )}{' '}
                    <button type="button" className={`${styles.button} ${styles.ghost}`} disabled={busy !== ''} onClick={() => verify(entry)}>
                      {busy === `verify:${entry.id}` ? 'Checking…' : 'Check file'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const LISTING_STATUS: Record<string, string> = {
  pending: 'Waiting for the marketplace owner to approve it',
  approved: 'Live on react-wp.com/plugins',
  rejected: 'Rejected',
  unlisted: 'Hidden by the marketplace owner',
  deprecated: 'Marked as no longer maintained',
};

/**
 * Listing on the React-WP marketplace (react-wp.com/plugins): send the plugin over this site's account link, see what
 * react-wp.com answered, stop automatic updates. This shop stays the seller (Buy on react-wp.com comes to this /store).
 */
function MarketplaceListingPanel({ product, readyToSell }: { product: DevProduct; readyToSell: boolean | null }) {
  const [overview, setOverview] = useState<ListingOverview | null>(null);
  const [backupConsent, setBackupConsent] = useState(false);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async (refresh: boolean) => {
    try {
      setOverview(await listingOverview(refresh));
    } catch (loadError) {
      setError(errorText(loadError, 'Could not read the marketplace listing.'));
    }
  }, []);
  useEffect(() => { load(true); }, [load]);

  const listing: DevListing | undefined = overview?.listings.find((row) => row.product_id === product.id);
  const priced = Number(product.price) > 0;
  const isBundle = product.kind === 'bundle';
  const listedIds = new Set((overview?.listings || []).filter((row) => row.plugin_id).map((row) => row.product_id));
  const unlisted = isBundle ? (product.bundle_items || []).filter((id) => !listedIds.has(id)) : [];
  const blockers = [
    overview && !overview.connected ? 'Connect this site to your react-wp.com account first: Plugins → Connect to react-wp.com.' : '',
    isBundle
      ? (product.status !== 'published' ? 'Put the bundle on sale in your own shop first.' : '')
      : (product.status !== 'published' || !product.current_version ? 'Put the plugin on sale in your own shop first (with a published version).' : ''),
    overview && unlisted.length ? `Send every plugin in this bundle to the marketplace first (${unlisted.length} not listed yet). The bundle is approved like a new plugin, and it lists plugins buyers can already find there.` : '',
    priced && readyToSell === false ? 'Finish Developers → Payments & key: a plugin with a price needs a shop that can take payments.' : '',
  ].filter(Boolean);

  const send = async () => {
    setBusy('send');
    setError('');
    setMessage('');
    try {
      const result = await sendListing(product.id, priced && backupConsent);
      setMessage(result.sent_package
        ? `Version ${product.current_version} was sent to react-wp.com. ${result.message}`.trim()
        : `Price and payment methods were sent to react-wp.com. ${result.message}`.trim());
      await load(false);
    } catch (sendError) {
      setError(errorText(sendError, 'Could not send the plugin to react-wp.com.'));
      await load(false);
    } finally {
      setBusy('');
    }
  };

  const stop = async () => {
    setBusy('stop');
    setError('');
    setMessage('');
    try {
      await stopListing(product.id);
      setMessage('Automatic updates are off. The listing stays on react-wp.com until the marketplace owner removes it.');
      await load(false);
    } catch (stopError) {
      setError(errorText(stopError, 'Could not stop the updates.'));
    } finally {
      setBusy('');
    }
  };

  return (
    <div style={{ marginTop: 14 }}>
      <h4 className={styles.panelTitle}>React-WP Marketplace</h4>
      {isBundle ? (
        <p className={styles.hint}>
          Send this bundle to react-wp.com/plugins. It goes to the marketplace owner for approval like a new plugin; a change to its plugins sends it
          back for approval. Buy on react-wp.com sends customers to your /store, where your payment accounts take the money and your key signs one licence per plugin.
        </p>
      ) : null}
      <p className={styles.hint} hidden={isBundle}>
        List this plugin on react-wp.com/plugins. The marketplace owner approves it once; after that every new version you publish here, and every
        price change, is sent and goes live after react-wp.com&apos;s own scan. You stay the seller: {priced
          ? 'Buy on react-wp.com sends customers to your /store, where your own payment accounts take the money and your key signs their licence.'
          : 'a free plugin is installed from the marketplace like any free plugin.'} Support is yours too.
      </p>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {message && <p className={styles.notice} role="status">{message}</p>}
      {overview?.refresh_error && <p className={styles.hint}>react-wp.com could not be asked for the latest status: {overview.refresh_error}</p>}
      {listing && (
        <ul className={styles.hint}>
          <li>Status: <strong>{LISTING_STATUS[listing.status] || listing.status || 'Sent, no answer yet'}</strong>{listing.checked_at ? ` · checked ${when(listing.checked_at)}` : ''}</li>
          <li>Version on react-wp.com: {listing.sent_version || '—'} · price sent: {listing.sent_price === null ? '—' : price(Number(listing.sent_price))} · last sent {when(listing.sent_at)}</li>
          <li>Automatic updates: {listing.requested ? 'on' : 'off'}</li>
          {priced && <li>Backup copy for your buyers: {listing.backup_consent ? 'agreed' : 'not agreed'}</li>}
          {(listing.open_complaints || 0) > 0 && (
            <li className={styles.error}>
              {listing.open_complaints} buyer complaint{listing.open_complaints === 1 ? ' is' : 's are'} open on react-wp.com. The marketplace owner reads them and
              may unlist the plugin; answering your buyers&apos; support requests and refunds quickly is the best way to avoid that.
            </li>
          )}
          {listing.message && <li>react-wp.com: {listing.message}</li>}
          {listing.error && <li className={styles.error}>The last send failed: {listing.error}</li>}
        </ul>
      )}
      {blockers.length > 0 && (
        <ul className={styles.error} role="status">{blockers.map((text) => <li key={text}>{text}</li>)}</ul>
      )}
      {priced && !listing?.backup_consent && (
        <label className={styles.check}>
          <input type="checkbox" checked={backupConsent} disabled={busy !== ''} onChange={(event) => setBackupConsent(event.target.checked)} />
          <span>
            If my shop stops answering for 30 days, react-wp.com may give the people who bought this plugin its last version from the copy it
            stores. Buyers see this on the listing, so it cannot be taken back after you send it.
          </span>
        </label>
      )}
      <div className={styles.row}>
        <button type="button" className={styles.button} disabled={busy !== '' || !overview || blockers.length > 0} onClick={send}>
          {busy === 'send' ? 'Sending…' : listing ? 'Send update now' : 'Send to React-WP Marketplace'}
        </button>
        {listing?.requested && (
          <button type="button" className={`${styles.button} ${styles.ghost}`} disabled={busy !== ''} onClick={stop}>{busy === 'stop' ? 'Stopping…' : 'Stop sending updates'}</button>
        )}
      </div>
    </div>
  );
}

/** One plugin: its details, its GitHub link, and its versions. */
function ProductPanel({ product, products, onChanged, onDeleted, onClose }: { product: DevProduct; products: DevProduct[]; onChanged: () => void; onDeleted: () => void; onClose: () => void }) {
  const isBundle = product.kind === 'bundle';
  const [items, setItems] = useState<string[]>(product.bundle_items || []);
  const [sale, setSale] = useState(product.sale_price === null || product.sale_price === undefined ? '' : String(product.sale_price));
  const [saleStarts, setSaleStarts] = useState(toLocalInput(product.sale_starts_at));
  const [saleEnds, setSaleEnds] = useState(toLocalInput(product.sale_ends_at));
  const [title, setTitle] = useState(product.title);
  const [description, setDescription] = useState(product.description);
  const [category, setCategory] = useState(product.category);
  const [tags, setTags] = useState<string[]>(product.tags || []);
  const [images, setImages] = useState({ icon_url: product.icon_url || '', banner_url: product.banner_url || '' });
  const [picking, setPicking] = useState<'icon_url' | 'banner_url' | null>(null);
  const [amount, setAmount] = useState(String(product.price));
  const [days, setDays] = useState(product.license_days ? String(product.license_days) : '');
  const [status, setStatus] = useState(product.status);
  const [releaseSource, setReleaseSource] = useState<'github' | 'zip'>(product.release_source === 'zip' ? 'zip' : 'github');
  const [rules, setRules] = useState<SellingRules>(() => normalizeRules(product.selling_rules));
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const readyToSell = useReadyToSell();
  const needsPayments = readyToSell === false && Number(amount) > 0;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy('save');
    setError('');
    setMessage('');
    try {
      await saveProduct({
        // Only a changed image is sent, so saving works on a database that has not run the newest schema yet.
        ...(images.icon_url !== (product.icon_url || '') ? { icon_url: images.icon_url } : {}),
        ...(images.banner_url !== (product.banner_url || '') ? { banner_url: images.banner_url } : {}),
        id: product.id, title, description, category, tags, price: Number(amount), license_days: days.trim() ? Number(days) : null, status, selling_rules: rules,
        ...(isBundle ? { bundle_items: items } : { release_source: releaseSource }),
        sale_price: sale.trim() ? Number(sale) : null,
        sale_starts_at: sale.trim() ? fromLocalInput(saleStarts) : null,
        sale_ends_at: sale.trim() ? fromLocalInput(saleEnds) : null,
      });
      setMessage('Saved.');
      onChanged();
    } catch (saveError) {
      setError(errorText(saveError, 'Could not save.'));
    } finally {
      setBusy('');
    }
  };

  const check = async (newToken = '') => {
    setBusy('check');
    setError('');
    setMessage('');
    try {
      const result = await importRelease({ product_id: product.id, ...(newToken ? { token: newToken } : {}) });
      if (newToken) setToken('');
      setMessage(result.changed
        ? `Release ${result.tag || result.version} was found, scanned and stored.${result.held ? ' It is held back until you publish it below.' : ''}`
        : (result.message || 'There is no newer release.'));
      onChanged();
    } catch (checkError) {
      setError(errorText(checkError, 'Could not read the release.'));
      onChanged();
    } finally {
      setBusy('');
    }
  };

  const remove = async () => {
    setBusy('delete');
    setError('');
    try {
      await deleteProduct(product.id);
      onDeleted();
    } catch (deleteError) {
      setError(errorText(deleteError, 'Could not delete the plugin.'));
      setConfirm(false);
    } finally {
      setBusy('');
    }
  };

  if (product.managed_by === 'marketplace') {
    // With the marketplace active, Manage opens its Inventory dialog (without the owner's decisions); otherwise a read-only summary.
    const MarketplaceManage = applyFilters<ComponentType<MarketplaceManageProps> | null>('rwp_developers_marketplace_manage', null);
    if (MarketplaceManage) {
      return <MarketplaceManage pluginId={product.marketplace_plugin_id} slug={product.slug} onClose={onClose} onChanged={onChanged} />;
    }
    return (
      <div className={styles.panel}>
        <h3 className={styles.panelTitle}>{product.title} <span className={styles.muted}>({product.slug})</span></h3>
        <p className={styles.notice} role="status">
          This plugin is managed by the <strong>Marketplace</strong>, which rules it and sells it. It is shown here so every plugin of yours is in one list;
          its title, price, status, versions and GitHub release are changed in Marketplace → Inventory → Manage, and the change shows up here the next time
          this list opens. The developer shop does not sell it.
        </p>
        <ul className={styles.hint}>
          <li>Price: {price(product.price)} · Status: {product.status === 'published' ? 'live in the marketplace' : product.status} · Version: {product.current_version || '—'}</li>
          {product.source_repo && <li>GitHub: <code>{product.source_repo}</code>{product.source_private ? ' (private)' : ''}{product.source_last_tag ? ' · latest seen ' + product.source_last_tag : ''} · last checked {when(product.source_checked_at)}</li>}
          {product.source_error && <li className={styles.error}>The last release check failed: {product.source_error}</li>}
        </ul>
      </div>
    );
  }

  return (
    <div className={styles.panel}>
      <h3 className={styles.panelTitle}>{product.title} <span className={styles.muted}>({product.slug})</span>{isBundle ? <> <span className={styles.badge}>Bundle</span></> : null}</h3>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {message && <p className={styles.notice} role="status">{message}</p>}
      <form onSubmit={save}>
        <div className={styles.row}>
          <div className={styles.field} style={{ flex: '2 1 260px' }}>
            <label htmlFor={`t-${product.id}`}>Title</label>
            <input id={`t-${product.id}`} className={styles.input} value={title} disabled={busy !== ''} onChange={(event) => setTitle(event.target.value)} required />
          </div>
          <div className={styles.field} style={{ flex: '0 1 150px' }}>
            <label htmlFor={`c-${product.id}`}>Category</label>
            <select id={`c-${product.id}`} className={styles.select} value={category} disabled={busy !== ''} onChange={(event) => setCategory(event.target.value)}>
              {CATEGORIES.map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
          </div>
          <div className={styles.field} style={{ flex: '0 1 130px' }}>
            <label htmlFor={`p-${product.id}`}>Price (USD, 0 = free)</label>
            <input id={`p-${product.id}`} className={styles.input} type="number" min="0" step="0.01" value={amount} disabled={busy !== ''} onChange={(event) => setAmount(event.target.value)} />
          </div>
          <div className={styles.field} style={{ flex: '0 1 150px' }}>
            <label htmlFor={`d-${product.id}`}>Licence lasts (days)</label>
            <input id={`d-${product.id}`} className={styles.input} type="number" min="1" max="3650" value={days} placeholder="Lifetime" disabled={busy !== ''} onChange={(event) => setDays(event.target.value)} />
          </div>
          {!isBundle && <div className={styles.field} style={{ flex: '0 1 200px' }}>
            <label htmlFor={`r-${product.id}`}>Which source rules the live version</label>
            <select id={`r-${product.id}`} className={styles.select} value={releaseSource} disabled={busy !== ''} onChange={(event) => setReleaseSource(event.target.value === 'zip' ? 'zip' : 'github')}>
              <option value="github">Latest GitHub release (default)</option>
              <option value="zip">Newest uploaded ZIP</option>
            </select>
          </div>}
          <div className={styles.field} style={{ flex: '0 1 150px' }}>
            <label htmlFor={`s-${product.id}`}>In the shop</label>
            <select id={`s-${product.id}`} className={styles.select} value={status} disabled={busy !== ''} onChange={(event) => setStatus(event.target.value as DevProduct['status'])}>
              <option value="draft">Draft (hidden)</option>
              <option value="published" disabled={needsPayments && product.status !== 'published'}>On sale</option>
              <option value="archived">Archived</option>
            </select>
          </div>
        </div>
        {needsPayments && (
          <p className={styles.error} role="alert">
            This plugin has a price, but your shop cannot take payments yet. Finish <a href={PAYMENTS_HREF}>Developers → Payments &amp; key</a> first
            (switch on a payment method, such as Stripe, NOWPayments or PayPal, and save its credentials), then put it on sale. A free
            plugin (price 0) needs nothing.
          </p>
        )}
        <SaleFields idPrefix={`sale-${product.id}`} sale={sale} starts={saleStarts} ends={saleEnds} onSale={setSale} onStarts={setSaleStarts} onEnds={setSaleEnds} disabled={busy !== ''} />
        {isBundle ? <BundlePicker products={bundleable(products, product.id)} value={items} onChange={setItems} disabled={busy !== ''} idPrefix={`b-${product.id}`} /> : null}
        <div className={styles.field}>
          <label htmlFor={`x-${product.id}`}>Description</label>
          <textarea id={`x-${product.id}`} className={styles.textarea} rows={3} value={description} disabled={busy !== ''} onChange={(event) => setDescription(event.target.value)} />
        </div>
        <PluginTagPicker idPrefix={`tags-${product.id}`} value={tags} onChange={setTags} disabled={busy !== ''} available={products.flatMap((entry) => entry.tags || [])} />
        <div className={styles.row}>
          {(['icon_url', 'banner_url'] as const).map((key) => {
            const label = key === 'icon_url' ? 'icon' : 'banner';
            return (
              <div key={key} className={styles.field}>
                <span>Marketplace {label} ({key === 'icon_url' ? 'square' : 'wide'})</span>
                {images[key] && <img src={images[key]} alt={`Chosen ${label}`} style={{ maxWidth: key === 'icon_url' ? 64 : 240, maxHeight: 90, objectFit: 'cover', borderRadius: 8 }} />}
                <button type="button" className={styles.button} disabled={busy !== ''} onClick={() => setPicking(key)}>Choose {label} from Media library</button>
                {images[key] && <button type="button" className={styles.button} disabled={busy !== ''} onClick={() => setImages((current) => ({ ...current, [key]: '' }))}>Remove {label}</button>}
              </div>
            );
          })}
        </div>
        {picking && (
          <MediaManager
            heading={picking === 'icon_url' ? 'Choose an icon' : 'Choose a banner'}
            onClose={() => setPicking(null)}
            onSelect={(item) => { setImages((current) => ({ ...current, [picking]: item.url })); setPicking(null); }}
          />
        )}
        <SellingRulesEditor value={rules} onChange={setRules} disabled={busy !== ''} />
        <p className={styles.hint} hidden={!isBundle}>A bundle has no versions of its own: buyers download each plugin&apos;s current version with its own licence.</p>
        <p className={styles.hint} hidden={isBundle}>
          {product.current_version ? `The shop offers version ${product.current_version}.` : 'No version is published yet, so this plugin cannot be put on sale.'}
          {' '}The shop offers the newest published version of the source you choose; until that source has a version, the other one is offered.
          {' '}The id <code>{product.slug}</code> cannot change: licence keys are issued for it.
        </p>
        <button type="submit" className={styles.button} disabled={busy !== ''}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
      </form>

      {product.source_repo && !isBundle && (
        <div style={{ marginTop: 14 }}>
          <h4 className={styles.panelTitle}>GitHub release</h4>
          <p className={styles.hint}>
            Linked to {product.source_private
              ? <code>{product.source_repo}</code>
              : <a href={`https://github.com/${product.source_repo}`} target="_blank" rel="noreferrer">{product.source_repo}</a>}{product.source_private ? ' (private)' : ''}.
            Its latest release is read when you press the button, and whenever this screen opens more than six hours after the last look.
            {product.source_last_tag ? ` Latest seen: ${product.source_last_tag}.` : ''} Last checked {when(product.source_checked_at)}.
          </p>
          {product.source_error && <p className={styles.error}>The last check could not use the release: {product.source_error}</p>}
          <button type="button" className={`${styles.button} ${styles.ghost}`} disabled={busy !== ''} onClick={() => check()}>{busy === 'check' ? 'Checking GitHub…' : 'Check for new release'}</button>
          {(product.source_private || Number(product.price) > 0) && (
            <div className={styles.field} style={{ marginTop: 10 }}>
              <label htmlFor={`k-${product.id}`}>Replace the repository access token</label>
              <input id={`k-${product.id}`} className={styles.input} type="password" autoComplete="off" spellCheck={false} value={token} disabled={busy !== ''}
                placeholder="github_pat_… (read-only “Contents” access to this one repository)" onChange={(event) => setToken(event.target.value)} />
              <p className={styles.hint}>A plugin you sell comes from a private repository. The token is sealed in your database and never shown again.</p>
              <button type="button" className={styles.button} disabled={busy !== '' || token.trim().length < 20} onClick={() => check(token.trim())}>Save token and check</button>
            </div>
          )}
        </div>
      )}

      {!isBundle && <div style={{ marginTop: 14 }}><VersionsPanel product={product} onChanged={onChanged} /></div>}

      <MarketplaceListingPanel product={product} readyToSell={readyToSell} />

      <div style={{ marginTop: 14 }}>
        <h4 className={styles.panelTitle}>Remove</h4>
        {confirm ? (
          <div className={styles.row}>
            <button type="button" className={`${styles.button} ${styles.danger}`} disabled={busy !== ''} onClick={remove}>{busy === 'delete' ? 'Deleting…' : 'Yes, delete it and its packages'}</button>
            <button type="button" className={`${styles.button} ${styles.ghost}`} onClick={() => setConfirm(false)}>Keep it</button>
          </div>
        ) : (
          <button type="button" className={`${styles.button} ${styles.danger}`} onClick={() => setConfirm(true)}>Delete this {isBundle ? 'bundle' : 'plugin'}…</button>
        )}
        <p className={styles.hint}>
          {isBundle ? 'A bundle that has been ordered cannot be deleted: archive it instead.' : 'A plugin that has been ordered, or that is in a bundle, cannot be deleted: archive it (or take it out of the bundle) instead.'}
        </p>
      </div>
    </div>
  );
}

/** Developers → Plugins: create, import from GitHub, edit, version, delete. */
export default function ProductsAdmin() {
  const [products, setProducts] = useState<DevProduct[] | null>(null);
  const [openId, setOpenId] = useState('');
  const [mode, setMode] = useState<'' | 'new' | 'github' | 'bundle'>('');
  const [bundleItems, setBundleItems] = useState<string[]>([]);
  const [bundlePrice, setBundlePrice] = useState('');
  const [bundleText, setBundleText] = useState('');
  const [slug, setSlug] = useState('');
  const [newRules, setNewRules] = useState<SellingRules>(() => normalizeRules({}));
  const [title, setTitle] = useState('');
  const [repo, setRepo] = useState('');
  const [repoToken, setRepoToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const autoChecked = useRef(false);

  const load = useCallback(() => {
    // The owner's marketplace plugins are mirrored first (quietly: a site without the marketplace just answers ).
    syncMarketplace().catch(() => undefined).then(() => listProducts()).then(setProducts).catch((loadError: unknown) => { setProducts([]); setError(errorText(loadError, 'Could not load your plugins. Has the Developers plugin been activated so its database schema is installed?')); });
  }, []);
  useEffect(() => { load(); }, [load]);

  // Plugins linked to GitHub look for a new release by themselves, at most every six hours, when this screen opens.
  useEffect(() => {
    if (!products || autoChecked.current) return;
    autoChecked.current = true;
    const due = products.filter((product) => product.source_repo && !product.managed_by && (!product.source_checked_at || Date.now() - Date.parse(product.source_checked_at) > SIX_HOURS)).slice(0, 3);
    if (!due.length) return;
    void (async () => {
      for (const product of due) await importRelease({ product_id: product.id }).catch(() => undefined);
      load();
    })();
  }, [products, load]);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const { product } = await saveProduct({ slug: slug.trim().toLowerCase(), title: title.trim(), selling_rules: newRules });
      setSlug('');
      setTitle('');
      setNewRules(normalizeRules({}));
      setMode('');
      setMessage(`“${product.title}” was created as a draft. Upload a version, then put it on sale.`);
      load();
      setOpenId(product.id);
    } catch (createError) {
      setError(errorText(createError, 'Could not create the plugin.'));
    } finally {
      setBusy(false);
    }
  };

  const createBundle = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const market = marketplaceSold(products || []).filter((entry) => bundleItems.includes(entry.id));
      if (market.length) {
        const bundle = await saveMarketplaceBundle({ slug: slug.trim().toLowerCase(), title: title.trim(), price: Number(bundlePrice), items: market.map((entry) => entry.slug), description: bundleText.trim() });
        setSlug('');
        setTitle('');
        setBundlePrice('');
        setBundleText('');
        setBundleItems([]);
        setMode('');
        setMessage(`“${bundle.title}” was created as a draft in the Marketplace. Write its description and details in Manage, then publish it.`);
        // The new bundle is mirrored into this list at once and its Manage dialog opens, so it can be finished right away.
        await syncMarketplace().catch(() => undefined);
        const list = await listProducts();
        setProducts(list);
        const mine = list.find((entry) => entry.marketplace_plugin_id === bundle.id);
        if (mine) setOpenId(mine.id);
        return;
      }
      const { product } = await saveProduct({ kind: 'bundle', slug: slug.trim().toLowerCase(), title: title.trim(), price: Number(bundlePrice), bundle_items: bundleItems, selling_rules: newRules });
      setSlug('');
      setTitle('');
      setBundlePrice('');
      setBundleItems([]);
      setNewRules(normalizeRules({}));
      setMode('');
      setMessage(`“${product.title}” was created as a draft bundle. Put it on sale with Manage, then send it to the marketplace if you like.`);
      load();
      setOpenId(product.id);
    } catch (createError) {
      setError(errorText(createError, 'Could not create the bundle.'));
    } finally {
      setBusy(false);
    }
  };

  const fromGithub = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await importRelease({ repository_url: repo.trim(), ...(repoToken.trim() ? { token: repoToken.trim() } : {}) });
      setRepo('');
      setRepoToken('');
      setMode('');
      setMessage(`“${result.slug}” ${result.version} was imported from ${result.tag}. ${result.held ? 'The scan found something to read, so it is held back until you publish it.' : 'It is a draft: set its price and put it on sale.'}`);
      load();
      if (result.product_id) setOpenId(result.product_id);
    } catch (importError) {
      setError(errorText(importError, 'Could not read that repository.'));
    } finally {
      setBusy(false);
    }
  };

  const open = (products || []).find((product) => product.id === openId) || null;

  return (
    <div className={styles.wrap}>
      <h2 className={styles.title}>Your plugins</h2>
      <p className={styles.subtitle}>
        Publish plugins from this site: import a GitHub release (the default) or upload a ZIP, choose which of the two rules the version your shop offers, set a price (or leave it free), and sell them
        with your own payment accounts. Each version is scanned before it is stored; packages sit in your own private storage.
      </p>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {message && <p className={styles.notice} role="status">{message}</p>}

      <div className={styles.row}>
        <button type="button" className={mode === 'new' ? styles.button : `${styles.button} ${styles.ghost}`} onClick={() => setMode(mode === 'new' ? '' : 'new')}>New plugin</button>
        <button type="button" className={mode === 'github' ? styles.button : `${styles.button} ${styles.ghost}`} onClick={() => setMode(mode === 'github' ? '' : 'github')}>Import from a GitHub release</button>
        <button type="button" className={mode === 'bundle' ? styles.button : `${styles.button} ${styles.ghost}`} onClick={() => setMode(mode === 'bundle' ? '' : 'bundle')}>New bundle</button>
      </div>

      {mode === 'bundle' && (
        <form className={styles.panel} onSubmit={createBundle}>
          <div className={styles.row}>
            <div className={styles.field}>
              <label htmlFor="bundle-slug">Bundle id</label>
              <input id="bundle-slug" className={styles.input} value={slug} required spellCheck={false} placeholder="my-starter-pack" disabled={busy} onChange={(event) => setSlug(event.target.value)} />
            </div>
            <div className={styles.field}>
              <label htmlFor="bundle-title">Title</label>
              <input id="bundle-title" className={styles.input} value={title} required disabled={busy} onChange={(event) => setTitle(event.target.value)} />
            </div>
            <div className={styles.field} style={{ flex: '0 1 150px' }}>
              <label htmlFor="bundle-price">Price (USD)</label>
              <input id="bundle-price" className={styles.input} type="number" min="0.5" step="0.01" value={bundlePrice} required disabled={busy} onChange={(event) => setBundlePrice(event.target.value)} />
            </div>
          </div>
          <BundlePicker products={bundleable(products || [])} market={marketplaceSold(products || [])} value={bundleItems} onChange={setBundleItems} disabled={busy} idPrefix="new-bundle" />
          {marketplaceSold(products || []).some((entry) => bundleItems.includes(entry.id)) ? (
            <div className={styles.field}>
              <label htmlFor="bundle-text">Description (you can change it later in Manage)</label>
              <textarea id="bundle-text" className={styles.input} rows={3} maxLength={4000} value={bundleText} disabled={busy} onChange={(event) => setBundleText(event.target.value)} />
            </div>
          ) : null}
          <p className={styles.hint}>The id is the bundle&apos;s address in your shop and on the marketplace; it cannot be changed later.</p>
          {marketplaceSold(products || []).some((entry) => bundleItems.includes(entry.id))
            ? <p className={styles.hint}>A Marketplace bundle is created as a draft. In Manage you write its description, change its price and publish it; buyers get a lifetime licence for every plugin in it, with the Marketplace&apos;s standard 28-day terms.</p>
            : <SellingRulesEditor value={newRules} onChange={setNewRules} disabled={busy} />}
          <button type="submit" className={styles.button} disabled={busy || bundleItems.length < 2}>{busy ? 'Creating…' : 'Create bundle'}</button>
          {bundleItems.length < 2 ? <p className={styles.hint} role="status">Tick at least 2 plugins to turn on Create bundle.</p> : null}
        </form>
      )}

      {mode === 'new' && (
        <form className={styles.panel} onSubmit={create}>
          <div className={styles.row}>
            <div className={styles.field}>
              <label htmlFor="new-slug">Plugin id</label>
              <input id="new-slug" className={styles.input} value={slug} required spellCheck={false} placeholder="my-plugin" disabled={busy} onChange={(event) => setSlug(event.target.value)} />
            </div>
            <div className={styles.field}>
              <label htmlFor="new-title">Title</label>
              <input id="new-title" className={styles.input} value={title} required disabled={busy} onChange={(event) => setTitle(event.target.value)} />
            </div>
          </div>
          <p className={styles.hint}>The id is what <code>manifest.json</code> says and what licence keys are issued for; it cannot be changed later.</p>
          <SellingRulesEditor value={newRules} onChange={setNewRules} disabled={busy} />
          <button type="submit" className={styles.button} disabled={busy}>{busy ? 'Creating…' : 'Create'}</button>
        </form>
      )}

      {mode === 'github' && (
        <form className={styles.panel} onSubmit={fromGithub}>
          <div className={styles.field}>
            <label htmlFor="gh-repo">Repository address</label>
            <input id="gh-repo" className={styles.input} value={repo} required spellCheck={false} placeholder="https://github.com/you/your-plugin" disabled={busy} onChange={(event) => setRepo(event.target.value)} />
          </div>
          <div className={styles.field}>
            <label htmlFor="gh-token">Access token (only for a private repository)</label>
            <input id="gh-token" className={styles.input} type="password" autoComplete="off" spellCheck={false} value={repoToken} placeholder="github_pat_… (leave empty for a public repository)" disabled={busy} onChange={(event) => setRepoToken(event.target.value)} />
          </div>
          <p className={styles.hint}>
            A repository with a published release (tag such as <code>v1.0.0</code>, equal to <code>version</code> in its <code>manifest.json</code>).
            The release is read, scanned and copied into your private storage. A plugin you <strong>sell</strong> must come from a <strong>private</strong> repository: paste a
            fine-grained token with read-only &ldquo;Contents&rdquo; access to that one repository. It is sealed in your database and never shown again. A free plugin from a public repository needs no token.
          </p>
          <button type="submit" className={styles.button} disabled={busy}>{busy ? 'Reading the release…' : 'Import'}</button>
        </form>
      )}

      {!products ? <p className={styles.muted}>Loading…</p> : !products.length ? (
        <p className={styles.hint}>You have no plugins here yet.</p>
      ) : (
        <div className={styles.panel}>
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead><tr><th>Plugin</th><th>Price</th><th>Version</th><th>Status</th><th /></tr></thead>
              <tbody>
                {products.map((product) => (
                  <tr key={product.id}>
                    <td><strong>{product.title}</strong>{product.managed_by === 'marketplace' && <> <span className={styles.badge}>Marketplace</span></>}{product.kind === 'bundle' && <> <span className={styles.badge}>Bundle · {product.bundle_items?.length || 0} plugins</span></>}<br /><span className={styles.muted}>{product.slug}{product.source_repo ? ` · ${product.source_repo}` : ''}</span></td>
                    <td>{product.sale_price !== null && product.sale_price !== undefined ? <><s>{price(product.price)}</s> {price(product.sale_price)}</> : price(product.price)}</td>
                    <td>{product.kind === 'bundle' ? '—' : (product.current_version || '—')}</td>
                    <td><span className={`${styles.badge} ${styles[product.status]}`}>{product.status === 'published' ? (product.managed_by === 'marketplace' ? 'live (marketplace)' : 'on sale') : product.status}</span></td>
                    <td><button type="button" className={`${styles.button} ${styles.ghost}`} onClick={() => setOpenId(openId === product.id ? '' : product.id)}>{openId === product.id ? 'Close' : 'Manage'}</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {open && <ProductPanel key={open.id} product={open} products={products || []} onChanged={load} onClose={() => setOpenId('')} onDeleted={() => { setOpenId(''); setMessage('The plugin was deleted.'); load(); }} />}
    </div>
  );
}
