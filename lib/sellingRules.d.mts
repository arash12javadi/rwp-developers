export type RefundMode = 'automatic' | 'review' | 'none';
export type Coverage = 'none' | 'days' | 'licence' | 'lifetime';
export interface SellingRules {
  preset: string;
  refund: RefundMode;
  refund_days: number;
  support: Coverage;
  support_days: number;
  updates: Coverage;
  updates_days: number;
  support_contact: string;
  terms_url: string;
  notes: string;
}
export interface RulePreset { id: string; label: string; summary: string; rules: Partial<SellingRules> }
export interface RuleLine { key: 'refund' | 'support' | 'updates'; label: string; text: string; tone: 'good' | 'limited' }
export const MAX_REFUND_DAYS: number;
export const MAX_COVERAGE_DAYS: number;
export const NOTES_MAX: number;
export const DEFAULT_RULES: Readonly<SellingRules>;
export const RULE_PRESETS: ReadonlyArray<RulePreset>;
export function safeWebAddress(value: unknown): string;
export function safeContact(value: unknown): string;
export function normalizeRules(raw: unknown): SellingRules;
export function rulesFromPreset(id: string): SellingRules;
export function checkRules(raw: unknown): { rules: SellingRules; problems: string[] };
export function canonicalRules(raw: unknown): string;
export function durationLabel(days: number): string;
export function refundLabel(rules: unknown): string;
export function describeRules(raw: unknown): RuleLine[];
export function refundWindow(raw: unknown, paidAt: string | null | undefined, now?: number): { guaranteed: boolean; canAsk: boolean; days: number };
