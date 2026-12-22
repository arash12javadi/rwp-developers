import { useId } from 'react';
import {
  DEFAULT_RULES, MAX_COVERAGE_DAYS, MAX_REFUND_DAYS, NOTES_MAX, RULE_PRESETS, describeRules, normalizeRules, rulesFromPreset,
  type Coverage, type RefundMode, type SellingRules,
} from '../lib/sellingRules.mjs';
import styles from '../developers.module.css';

interface Props {
  value: SellingRules;
  onChange: (rules: SellingRules) => void;
  disabled?: boolean;
}

const COVERAGE: Array<{ value: Coverage; label: string }> = [
  { value: 'licence', label: 'For as long as the licence lasts' },
  { value: 'days', label: 'For a number of days after purchase' },
  { value: 'lifetime', label: 'Lifetime' },
  { value: 'none', label: 'Not included' },
];

/**
 * The terms a plugin is sold under: refund, support and updates. Pick a ready-made set (28, 14 or 7 days, refund on request, no
 * refunds) and change any field, or start from "Custom". The same terms are shown to buyers in the shop and on the plugin's card on
 * react-wp.com, and can be changed again at any time; a change reaches react-wp.com by itself while the plugin is listed there.
 * Only the refund period is enforced by the shop; support and updates are promises, shown as such.
 */
export default function SellingRulesEditor({ value, onChange, disabled = false }: Props) {
  const id = useId();
  const rules = normalizeRules(value);
  // The text boxes keep exactly what is typed: normalising a half-typed address or a trailing space would erase it under the
  // cursor. Saving checks them (checkRules) and says what is wrong.
  const typed = {
    support_contact: String(value?.support_contact ?? ''),
    terms_url: String(value?.terms_url ?? ''),
    notes: String(value?.notes ?? ''),
  };
  const set = (patch: Partial<SellingRules>) => onChange({ ...normalizeRules({ ...rules, ...patch, preset: 'custom' }), ...typed });
  const type = (patch: Partial<SellingRules>) => onChange({ ...rules, ...typed, ...patch, preset: 'custom' });
  const refundOn = rules.refund !== 'none';

  return (
    <fieldset className={styles.rulesBox} disabled={disabled}>
      <legend className={styles.rulesTitle}>Terms of sale</legend>
      <p className={styles.hint}>
        What a buyer can expect. These appear on the plugin&rsquo;s card in your shop and in the React-WP marketplace, and you can change them later.
        Only the refund period is carried out by the shop itself; support and updates are promises you make to buyers.
      </p>

      <div className={styles.field}>
        <label htmlFor={`${id}-preset`}>Start from</label>
        <select
          id={`${id}-preset`}
          className={styles.select}
          value={rules.preset}
          onChange={(event) => {
            if (event.target.value === 'custom') onChange({ ...rules, ...typed, preset: 'custom' });
            else onChange({ ...rulesFromPreset(event.target.value), ...typed });
          }}
        >
          {RULE_PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
          <option value="custom">Custom (choose every term yourself)</option>
        </select>
        <p className={styles.hint}>{RULE_PRESETS.find((preset) => preset.id === rules.preset)?.summary || 'Your own terms, set below.'}</p>
      </div>

      <div className={styles.rulesGrid}>
        <div className={styles.field}>
          <label htmlFor={`${id}-refund`}>Refunds</label>
          <select id={`${id}-refund`} className={styles.select} value={rules.refund} onChange={(event) => set({ refund: event.target.value as RefundMode, refund_days: event.target.value === 'none' ? 0 : rules.refund_days || DEFAULT_RULES.refund_days })}>
            <option value="automatic">Money back, no questions asked</option>
            <option value="review">On request: I decide each one</option>
            <option value="none">No refunds</option>
          </select>
        </div>
        {refundOn && (
          <div className={styles.field}>
            <label htmlFor={`${id}-refund-days`}>{rules.refund === 'automatic' ? 'Guaranteed for (days)' : 'Requests accepted for (days)'}</label>
            <input id={`${id}-refund-days`} className={styles.input} type="number" min={1} max={MAX_REFUND_DAYS} value={rules.refund_days} onChange={(event) => set({ refund_days: Number(event.target.value) })} />
          </div>
        )}
        <div className={styles.field}>
          <label htmlFor={`${id}-support`}>Support</label>
          <select id={`${id}-support`} className={styles.select} value={rules.support} onChange={(event) => set({ support: event.target.value as Coverage, support_days: event.target.value === 'days' ? rules.support_days || 365 : 0 })}>
            {COVERAGE.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </div>
        {rules.support === 'days' && (
          <div className={styles.field}>
            <label htmlFor={`${id}-support-days`}>Support lasts (days)</label>
            <input id={`${id}-support-days`} className={styles.input} type="number" min={1} max={MAX_COVERAGE_DAYS} value={rules.support_days} onChange={(event) => set({ support_days: Number(event.target.value) })} />
          </div>
        )}
        <div className={styles.field}>
          <label htmlFor={`${id}-updates`}>Updates</label>
          <select id={`${id}-updates`} className={styles.select} value={rules.updates} onChange={(event) => set({ updates: event.target.value as Coverage, updates_days: event.target.value === 'days' ? rules.updates_days || 365 : 0 })}>
            {COVERAGE.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </div>
        {rules.updates === 'days' && (
          <div className={styles.field}>
            <label htmlFor={`${id}-updates-days`}>Updates last (days)</label>
            <input id={`${id}-updates-days`} className={styles.input} type="number" min={1} max={MAX_COVERAGE_DAYS} value={rules.updates_days} onChange={(event) => set({ updates_days: Number(event.target.value) })} />
          </div>
        )}
      </div>

      <div className={styles.rulesGrid}>
        <div className={styles.field}>
          <label htmlFor={`${id}-contact`}>Where buyers get support</label>
          <input id={`${id}-contact`} className={styles.input} value={typed.support_contact} placeholder="support@example.com or https://…" onChange={(event) => type({ support_contact: event.target.value })} />
        </div>
        <div className={styles.field}>
          <label htmlFor={`${id}-terms`}>Link to your own terms (optional)</label>
          <input id={`${id}-terms`} className={styles.input} value={typed.terms_url} placeholder="https://example.com/terms" onChange={(event) => type({ terms_url: event.target.value })} />
        </div>
      </div>
      <div className={styles.field}>
        <label htmlFor={`${id}-notes`}>One more sentence for the card (optional)</label>
        <input id={`${id}-notes`} className={styles.input} maxLength={NOTES_MAX} value={typed.notes} placeholder="For example: refunds are not possible once the plugin was used on more than one site." onChange={(event) => type({ notes: event.target.value })} />
      </div>

      <p className={styles.rulesPreview} aria-live="polite">
        <strong>Buyers will read:</strong>{' '}
        {describeRules(rules).map((line) => `${line.label}: ${line.text}`).join(' · ')}
      </p>
    </fieldset>
  );
}
