import React, { useRef, useState } from 'react';
import { X, KeyRound, Save, CheckCircle2, FolderOpen, RefreshCw, Palette, Puzzle } from 'lucide-react';
import { getLinksFeature, setLinksFeature } from '../utils/linksFeature';
import { PluginsSection } from './PluginsSection';
import { GoogleDriveSyncSection } from './GoogleDriveSyncSection';
import { fetchLiveModels, updateSettings } from '../api/client';
import { applyTheme, getSavedTheme, THEME_OPTIONS, type ThemeId } from '../utils/theme';
import type { AppSettings } from '../types';
import { useT } from '../i18n/useT';
import { t } from '../i18n/index.ts';
import type { ko } from '../i18n/ko.ts';
import { effectiveProvider, hasPaidOnlyInfo, isPaidOnly } from '../utils/aiAccess';

interface SettingsModalProps {
  settings: AppSettings;
  onClose: () => void;
  onSaved: (updated: AppSettings) => void;
  /** Called before saving a new notes folder; return false to cancel the save. */
  onBeforeNotesDirChange?: () => Promise<boolean>;
  /** True when the real settings could not be loaded: saving is blocked so defaults never overwrite them. */
  readOnly?: boolean;
  /** Called after Google Drive sync updates local files. */
  onSynced?: () => void;
}

/** Providers that can use their own server address (Base URL). */
const BASE_URL_PROVIDERS = ['ollama', 'custom'] as const;
type BaseUrlProvider = (typeof BASE_URL_PROVIDERS)[number];

function baseUrlHints(tr: typeof ko): Record<BaseUrlProvider, { label: string; placeholder: string }> {
  return {
    ollama: { label: tr.settingsOllamaBaseLabel, placeholder: tr.settingsOllamaBasePh },
    custom: { label: tr.settingsCustomBaseLabel, placeholder: tr.settingsCustomBasePh },
  };
}

function isBaseUrlProvider(p: string): p is BaseUrlProvider {
  return (BASE_URL_PROVIDERS as readonly string[]).includes(p);
}

function initialBases(settings: AppSettings): Record<BaseUrlProvider, string> {
  const result: Record<BaseUrlProvider, string> = { ollama: '', custom: '' };
  for (const p of BASE_URL_PROVIDERS) result[p] = settings.provider_bases[p] || '';
  return result;
}

/** Providers whose API key can be marked as a free-plan key. */
const FREE_KEY_PROVIDERS = ['gemini', 'openai', 'anthropic', 'openrouter'];

function getProviders(tr: typeof ko) {
  return [
    { id: 'gemini', label: 'Google Gemini', placeholder: 'AIza...' },
    { id: 'openai', label: 'OpenAI', placeholder: 'sk-...' },
    { id: 'anthropic', label: 'Anthropic Claude', placeholder: 'sk-ant-...' },
    { id: 'openrouter', label: 'OpenRouter', placeholder: 'sk-or-...' },
    { id: 'ollama', label: tr.settingsOllamaLabel, placeholder: tr.settingsOllamaKeyPh },
    { id: 'custom', label: 'Custom / LiteLLM Proxy', placeholder: tr.settingsCustomKeyPh },
  ];
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  onClose,
  onSaved,
  onBeforeNotesDirChange,
  readOnly = false,
  onSynced,
}) => {
  const initialThemeRef = useRef<ThemeId>(getSavedTheme());
  const [theme, setTheme] = useState<ThemeId>(initialThemeRef.current);
  const tr = useT();
  const PROVIDERS = getProviders(tr);
  const BASE_URL_HINTS = baseUrlHints(tr);
  const [provider, setProvider] = useState(settings.provider);
  const [model, setModel] = useState(settings.model);
  const [apiKeys, setApiKeys] = useState<Record<string, string>>({
    gemini: '',
    openai: '',
    anthropic: '',
    openrouter: '',
    custom: '',
  });
  const initialFreeKeysRef = useRef<Record<string, boolean>>(settings.free_keys ?? {});
  const [freeKeys, setFreeKeys] = useState<Record<string, boolean>>(initialFreeKeysRef.current);
  const initialBasesRef = useRef(initialBases(settings));
  const [bases, setBases] = useState<Record<BaseUrlProvider, string>>(initialBasesRef.current);
  const currentBase = isBaseUrlProvider(provider) ? bases[provider] : '';
  const customBaseChanged =
    bases.custom.trim().replace(/\/+$/, '') !==
    initialBasesRef.current.custom.trim().replace(/\/+$/, '');
  const [notesDir, setNotesDir] = useState(settings.notes_dir);
  const [systemPrompt, setSystemPrompt] = useState(settings.system_prompt);
  const [linksOn, setLinksOn] = useState(getLinksFeature);
  const [saving, setSaving] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [liveModels, setLiveModels] = useState<string[]>([]);
  const [modelFilter, setModelFilter] = useState('');
  const [error, setError] = useState<string | null>(null);

  const presets = settings.presets[provider] || [];
  const showingLive = liveModels.length > 0;
  const providerSettings: AppSettings = { ...settings, provider };
  const paidInfoKnown = hasPaidOnlyInfo(settings, provider);
  const isPresetPaidOnly = (m: string) => isPaidOnly(providerSettings, m);
  const freeKeyOn = freeKeys[provider] === true;
  const hidePaidPresets = !showingLive && freeKeyOn;
  const hiddenPaidCount = hidePaidPresets ? presets.filter(isPresetPaidOnly).length : 0;
  const displayedModels = (showingLive ? liveModels : presets)
    .filter((m) => !hidePaidPresets || !isPresetPaidOnly(m))
    .filter((m) => !modelFilter.trim() || m.toLowerCase().includes(modelFilter.toLowerCase()));
  const showPaidOnlyWarning =
    isPaidOnly(providerSettings, model) && freeKeys[effectiveProvider(model, provider)] === true;

  const handleProviderChange = (nextProvider: string) => {
    setProvider(nextProvider);
    setLiveModels([]);
    setModelFilter('');
    const nextPresets = settings.presets[nextProvider] || [];
    if (nextPresets.length > 0) {
      setModel(nextPresets[0]);
    }
  };

  const handleFetchLiveModels = async () => {
    setLoadingModels(true);
    setError(null);
    try {
      const res = await fetchLiveModels({
        provider,
        api_key: apiKeys[provider] || undefined,
        api_base: currentBase.trim() || undefined,
      });
      setLiveModels(res.models);
      if (res.models.length === 0) {
        setError(t().settingsNoModels);
      }
    } catch (err) {
      setError((err as Error).message || t().settingsModelsFailed);
    } finally {
      setLoadingModels(false);
    }
  };

  const handleSelectTheme = (nextTheme: ThemeId) => {
    setTheme(nextTheme);
    applyTheme(nextTheme, false);
  };

  const handleCancel = () => {
    applyTheme(initialThemeRef.current, false);
    onClose();
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) {
      setError(t().settingsCannotSaveClose);
      return;
    }
    setSaving(true);
    setError(null);
    if (notesDir.trim() !== settings.notes_dir && onBeforeNotesDirChange) {
      const ok = await onBeforeNotesDirChange();
      if (!ok) {
        setSaving(false);
        return;
      }
    }
    try {

      const keysToSend: Record<string, string> = {};
      for (const [k, v] of Object.entries(apiKeys)) {
        if (v.trim()) {
          keysToSend[k] = v.trim();
        }
      }

      // Send only the addresses that changed (an empty string clears one).
      const changedBases: Record<string, string> = {};
      for (const p of BASE_URL_PROVIDERS) {
        const next = bases[p].trim();
        if (next !== initialBasesRef.current[p].trim()) changedBases[p] = next;
      }

      // Send both true and false for changed providers so unchecking removes the mark.
      const changedFreeKeys: Record<string, boolean> = {};
      for (const p of FREE_KEY_PROVIDERS) {
        const next = freeKeys[p] === true;
        if (next !== (initialFreeKeysRef.current[p] === true)) changedFreeKeys[p] = next;
      }

      const updated = await updateSettings({
        provider,
        ...(Object.keys(changedFreeKeys).length > 0 ? { free_keys: changedFreeKeys } : {}),
        model,
        api_keys: Object.keys(keysToSend).length > 0 ? keysToSend : undefined,
        ...(Object.keys(changedBases).length > 0 ? { provider_bases: changedBases } : {}),
        notes_dir: notesDir,
        system_prompt: systemPrompt,
      });
      applyTheme(theme, true);
      if (linksOn !== getLinksFeature()) setLinksFeature(linksOn);
      onSaved(updated);
      onClose();
    } catch (err) {
      setError((err as Error).message || t().settingsSaveFailed);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
    >
      <form
        onSubmit={handleSave}
        className="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-indigo-400" />
            <h2 className="text-sm font-semibold text-slate-100">
              {tr.settingsTitle}
            </h2>
          </div>
          <button
            type="button"
            onClick={handleCancel}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-5 text-xs">
          {/* Eye-care Theme selector */}
          <div>
            <label className="mb-2 flex items-center gap-1.5 font-medium text-slate-300">
              <Palette className="h-3.5 w-3.5 text-indigo-400" />
              {tr.settingsThemeLabel}
            </label>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {THEME_OPTIONS.map((opt) => {
                const selected = theme === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => handleSelectTheme(opt.id)}
                    className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left transition ${
                      selected
                        ? 'border-indigo-500 bg-indigo-600/20 text-slate-100'
                        : 'border-slate-700 bg-slate-950/60 text-slate-300 hover:border-slate-600'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium">{tr[opt.labelKey]}</div>
                      <div className="truncate text-[10px] text-slate-400">
                        {tr[opt.descKey]}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {opt.swatches.map((hex, i) => (
                        <span
                          key={i}
                          style={{ backgroundColor: hex }}
                          className="h-3.5 w-3.5 rounded-full border border-black/25 shadow-xs"
                        />
                      ))}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
          {/* Extra features (off by default; applied on save) */}
          <div>
            <label className="mb-2 flex items-center gap-1.5 font-medium text-slate-300">
              <Puzzle className="h-3.5 w-3.5 text-indigo-400" />
              {tr.settingsExtrasTitle}
            </label>
            <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-slate-700 bg-slate-950/60 px-3 py-2">
              <input
                type="checkbox"
                checked={linksOn}
                onChange={(e) => setLinksOn(e.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 accent-indigo-500"
              />
              <span className="min-w-0">
                <span className="block font-medium text-slate-200">{tr.settingsLinksLabel}</span>
                <span className="block text-[10px] text-slate-400">{tr.settingsLinksDesc}</span>
              </span>
            </label>
          </div>
          {/* Plugins (applied at once, not on save) */}
          <PluginsSection />
          {/* Google Drive sync (applied at once, not on save) */}
          <GoogleDriveSyncSection onSynced={onSynced} />
          {/* Local notes directory */}
          <div>
            <label className="mb-1.5 flex items-center gap-1.5 font-medium text-slate-300">
              <FolderOpen className="h-3.5 w-3.5 text-slate-400" />
              {tr.settingsNotesDirLabel}
            </label>
            <input
              type="text"
              value={notesDir}
              onChange={(e) => setNotesDir(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-hidden"
            />
          </div>

          {/* Provider selection */}
          <div>
            <label className="mb-2 block font-medium text-slate-300">
              {tr.settingsProviderLabel}
            </label>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {PROVIDERS.map((p) => {
                const configured = settings.has_api_keys[p.id];
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => handleProviderChange(p.id)}
                    className={`flex items-center justify-between rounded-lg border px-3 py-2 text-left transition ${
                      provider === p.id
                        ? 'border-indigo-500 bg-indigo-600/20 text-indigo-200'
                        : 'border-slate-700 bg-slate-950/60 text-slate-300 hover:border-slate-600'
                    }`}
                  >
                    <span className="truncate font-medium">{p.label}</span>
                    {configured && (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* API Key for selected provider */}
          {provider !== 'ollama' && (
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label className="font-medium text-slate-300">
                  {tr.settingsApiKeyLabel(PROVIDERS.find((p) => p.id === provider)?.label ?? '')}
                </label>
                {settings.has_api_keys[provider] && (
                  <span className="text-[11px] text-emerald-400">
                    {tr.settingsKeySaved(settings.api_keys_masked[provider])}
                  </span>
                )}
              </div>
              <input
                type="password"
                value={apiKeys[provider] || ''}
                onChange={(e) =>
                  setApiKeys((prev) => ({ ...prev, [provider]: e.target.value }))
                }
                placeholder={
                  settings.has_api_keys[provider]
                    ? tr.settingsKeyOverwritePh
                    : PROVIDERS.find((p) => p.id === provider)?.placeholder
                }
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-hidden"
              />
              {FREE_KEY_PROVIDERS.includes(provider) && (
                <label className="mt-2 flex items-center gap-1.5 text-[11px] text-slate-300">
                  <input
                    type="checkbox"
                    checked={freeKeyOn}
                    onChange={(e) =>
                      setFreeKeys((prev) => ({ ...prev, [provider]: e.target.checked }))
                    }
                    className="h-3.5 w-3.5 accent-indigo-500"
                  />
                  {tr.settingsFreeKey}
                </label>
              )}
              <p className="mt-1 text-[11px] text-slate-500">
                {tr.settingsKeyStoredPre}
                {settings.settings_file ? (
                  <>
                    {' '}
                    (<code className="break-all text-slate-400">{settings.settings_file}</code>)
                  </>
                ) : null}
                {tr.settingsKeyStoredPost}
              </p>
            </div>
          )}

          {/* Model input + live fetch + presets */}
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label className="font-medium text-slate-300">
                {tr.settingsModelLabel}
              </label>
              <button
                type="button"
                onClick={handleFetchLiveModels}
                disabled={loadingModels}
                className="inline-flex items-center gap-1 rounded-md border border-indigo-500/40 bg-indigo-500/10 px-2 py-1 text-[11px] font-medium text-indigo-300 hover:bg-indigo-500/20 disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${loadingModels ? 'animate-spin' : ''}`} />
                {loadingModels ? tr.settingsLoading : tr.settingsFetchLive}
              </button>
            </div>
            <input
              type="text"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder={tr.settingsModelPh}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-hidden"
            />
            {liveModels.length > 8 && (
              <input
                type="text"
                value={modelFilter}
                onChange={(e) => setModelFilter(e.target.value)}
                placeholder={tr.settingsModelSearchPh(liveModels.length)}
                className="mt-2 w-full rounded-md border border-slate-800 bg-slate-950/70 px-2.5 py-1.5 text-[11px] text-slate-200 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-hidden"
              />
            )}
            {displayedModels.length > 0 && (
              <div className="mt-2 flex max-h-36 flex-wrap gap-1.5 overflow-y-auto pr-1">
                {displayedModels.slice(0, 60).map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setModel(preset)}
                    className={`rounded-md border px-2 py-1 font-mono text-[11px] transition ${
                      model === preset
                        ? 'border-indigo-500 bg-indigo-600/30 text-indigo-200'
                        : 'border-slate-700 bg-slate-800/70 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {preset}
                    {!showingLive && paidInfoKnown && (
                      <span
                        className={`ml-1.5 text-[11px] ${
                          isPresetPaidOnly(preset) ? 'text-amber-400' : 'text-emerald-400'
                        }`}
                      >
                        {isPresetPaidOnly(preset) ? tr.settingsPaidOnly : tr.settingsFreeOk}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
            {hiddenPaidCount > 0 && (
              <p className="mt-1 text-[11px] text-slate-500">
                {tr.settingsHiddenPaid(hiddenPaidCount)}
              </p>
            )}
            {showPaidOnlyWarning && (
              <p className="mt-1 text-[11px] text-amber-400">
                {tr.settingsPaidOnlyWarn}
              </p>
            )}
          </div>

          {/* Server address (Base URL), saved separately for each provider */}
          {isBaseUrlProvider(provider) && (
            <div>
              <label className="mb-1.5 block font-medium text-slate-300">
                {BASE_URL_HINTS[provider].label}
              </label>
              <input
                type="text"
                value={bases[provider]}
                onChange={(e) => {
                  const value = e.target.value;
                  setBases((prev) => ({ ...prev, [provider]: value }));
                }}
                placeholder={BASE_URL_HINTS[provider].placeholder}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-hidden"
              />
              {provider === 'custom' &&
                customBaseChanged &&
                settings.has_api_keys.custom &&
                !apiKeys.custom.trim() && (
                  <p className="mt-1 text-[11px] text-amber-400">
                    {tr.settingsCustomKeyWipe}
                  </p>
                )}
            </div>
          )}

          {/* System prompt */}
          <div>
            <label className="mb-1.5 block font-medium text-slate-300">
              {tr.settingsSystemPrompt}
            </label>
            <textarea
              rows={3}
              value={systemPrompt}
              placeholder={tr.defaultSystemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-hidden"
            />
          </div>

          {error && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-rose-300">
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-slate-800 px-5 py-3">
          <button
            type="button"
            onClick={handleCancel}
            className="rounded-lg border border-slate-700 px-3.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800"
          >
            {tr.cancel}
          </button>
          <button
            type="submit"
            disabled={saving || readOnly}
            title={readOnly ? tr.settingsCannotSave : undefined}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? tr.settingsSaving : tr.settingsSaveApply}
          </button>
        </div>
      </form>
    </div>
  );
};
