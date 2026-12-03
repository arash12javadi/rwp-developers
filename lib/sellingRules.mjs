/**
 * The terms a developer sells a plugin under: refund, support and updates.
 *
 * ONE FILE, TWO COPIES. `plugins/rwp-developers/lib/sellingRules.mjs` and `plugins/rwp-plugin-marketplace/lib/sellingRules.mjs` are
 * byte-for-byte the same, because neither plugin may depend on the other (nor on a core release): the shop validates and enforces
 * the rules, the marketplace validates what it receives and shows it on the plugin's card. `tests/sellingRules.test.mjs` fails when
 * the two differ, so change both together.
 *
 * Stored as one JSON object (`dev_products.selling_rules`, `rwp_plugins.selling_rules`) so a rule can be added later without a
 * migration. Whatever arrives is normalised: unknown keys are dropped, numbers are clamped, text is cut. The refund window is the
 * only rule the database enforces (`dev_refund_open`); the others are promises shown to buyers.
 */

/** @typedef {'automatic' | 'review' | 'none'} RefundMode */
/** @typedef {'none' | 'days' | 'licence' | 'lifetime'} Coverage */
/**
 * @typedef {object} SellingRules
 * @property {string} preset      the preset these rules came from, or 'custom'
 * @property {RefundMode} refund  automatic = guaranteed within the window; review = the seller decides within the window; none = no refunds
 * @property {number} refund_days the window, in days (ignored when refund is 'none')
 * @property {Coverage} support   how long the seller answers questions about the plugin
 * @property {number} support_days
 * @property {Coverage} updates   how long a buyer gets new versions
 * @property {number} updates_days
 * @property {string} support_contact  a web address or an email address
 * @property {string} terms_url        the seller's own terms, if any
 * @property {string} notes            one extra sentence for the card
 */

export const MAX_REFUND_DAYS = 365;
export const MAX_COVERAGE_DAYS = 3650;
export const NOTES_MAX = 300;

/** What a plugin is sold under until its developer chooses something else: the 28 days the platform has always given. */
export const DEFAULT_RULES = Object.freeze({
  preset: 'standard',
  refund: 'automatic',
  refund_days: 28,
  support: 'licence',
  support_days: 0,
  updates: 'licence',
  updates_days: 0,
  support_contact: '',
  terms_url: '',
  notes: '',
});

/** Ready-made choices for the form. `rules` is merged over the defaults; the person can edit any field afterwards. */
export const RULE_PRESETS = Object.freeze([
  { id: 'standard', label: 'Standard: 28-day money back', summary: 'Refund within 28 days of payment, no questions asked. Support and updates for as long as the licence lasts.', rules: {} },
  { id: 'fortnight', label: '14-day money back', summary: 'Refund within 14 days of payment, no questions asked.', rules: { refund_days: 14 } },
  { id: 'week', label: '7-day money back', summary: 'Refund within 7 days of payment, no questions asked.', rules: { refund_days: 7 } },
  { id: 'review', label: 'Refund on request (30 days)', summary: 'Buyers ask within 30 days and you decide each request.', rules: { refund: 'review', refund_days: 30 } },
  { id: 'none', label: 'No refunds', summary: 'The plugin is sold as it is. Say so clearly on the card; buyers can still write to you.', rules: { refund: 'none', refund_days: 0 } },
]);

const oneOf = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);

const whole = (value, min, max, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.trunc(number))) : fallback;
};

const clean = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** A web address that is https (or http for a test host), or ''. */
export const safeWebAddress = (value) => {
  const text = clean(value, 300);
  if (!text) return '';
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    return url.href;
  } catch {
    return '';
  }
};

/** An email address or a web address for support, or ''. */
export const safeContact = (value) => {
  const text = clean(value, 200);
  if (/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}$/.test(text)) return text;
  return safeWebAddress(text);
};

/**
 * Whatever was stored or sent, as valid rules. Never throws; a missing or broken value becomes the defaults.
 * @returns {SellingRules}
 */
export function normalizeRules(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      value = null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...DEFAULT_RULES };
  const refund = oneOf(value.refund, ['automatic', 'review', 'none'], DEFAULT_RULES.refund);
  const support = oneOf(value.support, ['none', 'days', 'licence', 'lifetime'], DEFAULT_RULES.support);
  const updates = oneOf(value.updates, ['none', 'days', 'licence', 'lifetime'], DEFAULT_RULES.updates);
  const presetIds = RULE_PRESETS.map((preset) => preset.id);
  return {
    preset: oneOf(value.preset, [...presetIds, 'custom'], 'custom'),
    refund,
    refund_days: refund === 'none' ? 0 : whole(value.refund_days, 1, MAX_REFUND_DAYS, DEFAULT_RULES.refund_days),
    support,
    support_days: support === 'days' ? whole(value.support_days, 1, MAX_COVERAGE_DAYS, 365) : 0,
    updates,
    updates_days: updates === 'days' ? whole(value.updates_days, 1, MAX_COVERAGE_DAYS, 365) : 0,
    support_contact: safeContact(value.support_contact),
    terms_url: safeWebAddress(value.terms_url),
    notes: clean(value.notes, NOTES_MAX),
  };
}

/** The rules of a preset. */
export function rulesFromPreset(id) {
  const preset = RULE_PRESETS.find((entry) => entry.id === id) || RULE_PRESETS[0];
  return normalizeRules({ ...DEFAULT_RULES, ...preset.rules, preset: preset.id });
}

/**
 * Normalises what a developer submitted and says what was wrong with it, so the form can tell them instead of silently fixing it.
 * @returns {{ rules: SellingRules, problems: string[] }}
 */
export function checkRules(raw) {
  const problems = [];
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (raw !== undefined && raw !== null && raw !== '' && (typeof raw !== 'object' || Array.isArray(raw))) problems.push('The selling rules are not in a form this shop understands.');
  if (input.refund && !['automatic', 'review', 'none'].includes(input.refund)) problems.push('Choose how refunds work: automatic, on request, or none.');
  if (input.refund && input.refund !== 'none') {
    const days = Number(input.refund_days);
    if (!Number.isInteger(days) || days < 1 || days > MAX_REFUND_DAYS) problems.push(`The refund period is between 1 and ${MAX_REFUND_DAYS} days.`);
  }
  for (const key of ['support', 'updates']) {
    if (input[key] === 'days') {
      const days = Number(input[`${key}_days`]);
      if (!Number.isInteger(days) || days < 1 || days > MAX_COVERAGE_DAYS) problems.push(`How long ${key} lasts is between 1 and ${MAX_COVERAGE_DAYS} days.`);
    }
  }
  if (input.support_contact && !safeContact(input.support_contact)) problems.push('The support contact has to be an email address or a web address starting with https://.');
  if (input.terms_url && !safeWebAddress(input.terms_url)) problems.push('The link to your terms has to be a web address starting with https://.');
  if (String(input.notes || '').length > NOTES_MAX) problems.push(`The extra note is at most ${NOTES_MAX} characters.`);
  return { rules: normalizeRules(raw), problems };
}

/** A stable text form, to tell whether rules changed since they were last sent. */
export const canonicalRules = (raw) => {
  const rules = normalizeRules(raw);
  return JSON.stringify(Object.keys(DEFAULT_RULES).sort().map((key) => [key, rules[key]]));
};

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** `365` → "1 year", `90` → "90 days". */
export function durationLabel(days) {
  if (days >= 365 && days % 365 === 0) return plural(days / 365, 'year');
  if (days >= 60 && days % 30 === 0) return plural(days / 30, 'month');
  return plural(days, 'day');
}

/** "14-day money back", "Refund on request within 30 days", "No refunds". */
export function refundLabel(rules) {
  const r = normalizeRules(rules);
  if (r.refund === 'none') return 'No refunds';
  if (r.refund === 'review') return `Refund on request within ${durationLabel(r.refund_days)}`;
  return `${r.refund_days}-day money back`;
}

const coverageLabel = (kind, mode, days, noun) => {
  if (mode === 'none') return `No ${noun}`;
  if (mode === 'lifetime') return `Lifetime ${noun}`;
  if (mode === 'days') return `${noun[0].toUpperCase()}${noun.slice(1)} for ${durationLabel(days)}`;
  return `${noun[0].toUpperCase()}${noun.slice(1)} while the licence lasts`;
};

/** The lines a plugin card shows, in order, each with a tone so the screen can colour a missing promise differently. */
export function describeRules(raw) {
  const r = normalizeRules(raw);
  const lines = [
    { key: 'refund', label: 'Refunds', text: refundLabel(r), tone: r.refund === 'none' ? 'limited' : 'good' },
    { key: 'support', label: 'Support', text: coverageLabel('support', r.support, r.support_days, 'support'), tone: r.support === 'none' ? 'limited' : 'good' },
    { key: 'updates', label: 'Updates', text: coverageLabel('updates', r.updates, r.updates_days, 'updates'), tone: r.updates === 'none' ? 'limited' : 'good' },
  ];
  return lines;
}

/** Whole days since `since` (a date or timestamp); `null` when the date is unknown. */
const daysSince = (since, now) => {
  const time = Date.parse(String(since || ''));
  return Number.isFinite(time) ? Math.floor((now - time) / 86_400_000) : null;
};

/**
 * Whether a purchase made at `paidAt` can still be refunded without the seller's say-so, and whether a request can still be made.
 * The database applies the same arithmetic; this one answers the screens.
 * @returns {{ guaranteed: boolean, canAsk: boolean, days: number }}
 */
export function refundWindow(raw, paidAt, now = Date.now()) {
  const r = normalizeRules(raw);
  const age = daysSince(paidAt, now);
  const inside = age !== null && age <= r.refund_days;
  if (r.refund === 'none') return { guaranteed: false, canAsk: false, days: 0 };
  if (r.refund === 'review') return { guaranteed: false, canAsk: inside, days: r.refund_days };
  // Automatic: guaranteed inside the window; after it a request goes to the seller, as it always has.
  return { guaranteed: inside, canAsk: true, days: r.refund_days };
}
