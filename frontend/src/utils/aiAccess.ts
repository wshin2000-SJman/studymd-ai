// Pure rules for "free key" and "web search support". No React / DOM so node:test can import it.
// Mirrors rust-server/src/llm.rs (route_model, provider_label).
import type { AppSettings } from '../types';

export const FREE_BLOCK_MSG =
  "무료 API에서는 웹 검색을 쓸 수 없습니다. 설정에서 '무료 키' 표시를 끄거나 유료 키를 쓰세요.";
export const SEARCH_DENIED_MSG =
  "웹 검색이 거부되었습니다. 무료 키이거나 검색 한도를 넘었을 수 있습니다. 설정에서 '무료 키'를 표시하면 이 스위치가 꺼집니다.";
export const SEARCH_OFF_HINT = ' 웹 검색을 끄고 다시 해 보세요.';
export const NO_SEARCH_LINE = '(이번 답은 웹 검색 없이 작성되었습니다)';
export const FREE_503_HINT =
  '무료 키는 서버가 붐빌 때 먼저 거절됩니다. Flash 계열 모델을 쓰면 덜 막힙니다.';

export function UNSUPPORTED_MSG(label: string): string {
  return `지금 고른 AI(${label})는 이 앱에서 웹 검색을 지원하지 않습니다.`;
}

export function RETRY_STATUS(n: number): string {
  return `AI 서버가 붐벼 다시 시도하는 중… (${n}/2)`;
}

const PREFIX_TABLE: [string, string][] = [
  ['gemini/', 'gemini'],
  ['vertex_ai/', 'gemini'],
  ['openai/', 'openai'],
  ['anthropic/', 'anthropic'],
  ['openrouter/', 'openrouter'],
  ['ollama/', 'ollama'],
  ['ollama_chat/', 'ollama'],
];

const LABELS: Record<string, string> = {
  gemini: 'Gemini',
  openai: 'OpenAI',
  anthropic: 'Claude',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
};

export function providerLabel(provider: string): string {
  return LABELS[provider] ?? '사용자 지정';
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

export function webSearchBlockReason(settings: AppSettings, model: string): string | null {
  const provider = effectiveProvider(model, settings.provider);
  const supported = settings.web_search_providers ?? [];
  if (!supported.includes(provider)) return UNSUPPORTED_MSG(providerLabel(provider));
  if (isFreeTarget(settings, model)) return FREE_BLOCK_MSG;
  return null;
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

/** (Does nothing until the real settings are loaded.) When the web-search switch is on but the model/settings now block it: turn it off, and toast the reason unless it was just shown. */
export function webSearchAutoOff(
  on: boolean,
  reason: string | null,
  lastToasted: string | null,
  loaded = true
): { turnOff: boolean; toast: string | null } {
  if (!loaded || !on || reason === null) return { turnOff: false, toast: null };
  return { turnOff: true, toast: reason === lastToasted ? null : reason };
}
