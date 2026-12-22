// Pure rules for "free key" and "web search support". No React / DOM so node:test can import it.
// Mirrors rust-server/src/llm.rs (route_model, provider_label).
import type { AppSettings } from '../types';
import { t } from '../i18n/index.ts';

// Messages are resolved at call time (never cached) so a language switch applies at once.
export function freeBlockMsg(): string {
  return t().freeBlockMsg;
}

export function unsupportedMsg(label: string): string {
  return t().unsupportedMsg(label);
}

const PREFIX_TABLE: [string, string][] = [
  ['gemini/', 'gemini'],
  ['openai/', 'openai'],
  ['anthropic/', 'anthropic'],
  ['openrouter/', 'openrouter'],
  ['ollama/', 'ollama'],
];

const LABELS: Record<string, string> = {
  gemini: 'Gemini',
  openai: 'OpenAI',
  anthropic: 'Claude',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
};

export function providerLabel(provider: string): string {
  return LABELS[provider] ?? t().customProvider;
}

export function effectiveProvider(model: string, selected: string): string {
  const m = model.trim().toLowerCase();
  const sel = selected.trim().toLowerCase();
  if (m.startsWith(`${sel}/`)) return sel;
  if (sel === 'openrouter' || sel === 'custom') return sel;
  for (const [prefix, provider] of PREFIX_TABLE) {
    if (m.startsWith(prefix)) return provider;
  }
  return sel;
}

/** Model id with the routing prefix removed (only when it is the effective provider's own prefix). */
function stripPrefix(model: string, provider: string): string {
  const m = model.trim();
  const lower = m.toLowerCase();
  for (const [prefix, p] of PREFIX_TABLE) {
    if (p === provider && lower.startsWith(prefix)) return m.slice(prefix.length);
  }
  return m;
}

export function isFreeTarget(settings: AppSettings, model: string): boolean {
  const provider = effectiveProvider(model, settings.provider);
  if (settings.free_keys?.[provider] === true) return true;
  if (provider !== 'openrouter') return false;
  return stripPrefix(model, provider).toLowerCase().endsWith(':free');
}

/** Why web search is blocked, as a code (never compare message text). */
export type WebSearchBlock = { code: 'unsupported'; label: string } | { code: 'free' };

export function webSearchBlock(settings: AppSettings, model: string): WebSearchBlock | null {
  const provider = effectiveProvider(model, settings.provider);
  const supported = settings.web_search_providers ?? [];
  if (!supported.includes(provider)) return { code: 'unsupported', label: providerLabel(provider) };
  if (isFreeTarget(settings, model)) return { code: 'free' };
  return null;
}

/** Message for a block code, in the current language (call at display time). */
export function webSearchBlockMessage(block: WebSearchBlock): string {
  return block.code === 'free' ? freeBlockMsg() : unsupportedMsg(block.label);
}

export function webSearchBlockReason(settings: AppSettings, model: string): string | null {
  const block = webSearchBlock(settings, model);
  return block === null ? null : webSearchBlockMessage(block);
}

export function isPaidOnly(settings: AppSettings, model: string): boolean {
  const list = settings.paid_only_models ?? [];
  if (list.length === 0) return false;
  const provider = effectiveProvider(model, settings.provider);
  const m = model.trim();
  const full = m.toLowerCase().startsWith(`${provider}/`) ? m : `${provider}/${m}`;
  const fl = full.toLowerCase();
  return list.some((x) => x.toLowerCase() === fl);
}

/** True when the paid-only list knows at least one model of this provider (so free/paid tags are meaningful). */
export function hasPaidOnlyInfo(settings: AppSettings, provider: string): boolean {
  const prefix = `${provider.trim().toLowerCase()}/`;
  return (settings.paid_only_models ?? []).some((x) => x.toLowerCase().startsWith(prefix));
}

/** (Does nothing until the real settings are loaded.) When the web-search switch is on but the model/settings now block it: turn it off, and return the block key to toast (null when it was just shown; `key` is a code, never translated text) unless it was just shown. */
export function webSearchAutoOff(
  on: boolean,
  key: string | null,
  lastToasted: string | null,
  loaded = true
): { turnOff: boolean; toast: string | null } {
  if (!loaded || !on || key === null) return { turnOff: false, toast: null };
  return { turnOff: true, toast: key === lastToasted ? null : key };
}
