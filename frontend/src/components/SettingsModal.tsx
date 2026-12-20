import React, { useRef, useState } from 'react';
import { X, KeyRound, Save, CheckCircle2, FolderOpen, Server, RefreshCw, Palette } from 'lucide-react';
import { fetchLiveModels, getApiBaseUrl, setApiBaseUrl, updateSettings } from '../api/client';
import { applyTheme, getSavedTheme, THEME_OPTIONS, type ThemeId } from '../utils/theme';
import type { AppSettings } from '../types';

interface SettingsModalProps {
  settings: AppSettings;
  onClose: () => void;
  onSaved: (updated: AppSettings) => void;
}

const PROVIDERS = [
  { id: 'gemini', label: 'Google Gemini', placeholder: 'AIza...' },
  { id: 'openai', label: 'OpenAI', placeholder: 'sk-...' },
  { id: 'anthropic', label: 'Anthropic Claude', placeholder: 'sk-ant-...' },
  { id: 'openrouter', label: 'OpenRouter', placeholder: 'sk-or-...' },
  { id: 'ollama', label: 'Ollama (로컬)', placeholder: '로컬 Ollama는 키 불필요' },
  { id: 'custom', label: 'Custom / LiteLLM Proxy', placeholder: 'API Key (선택)' },
];

export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  onClose,
  onSaved,
}) => {
  const initialThemeRef = useRef<ThemeId>(getSavedTheme());
  const [theme, setTheme] = useState<ThemeId>(initialThemeRef.current);
  const [provider, setProvider] = useState(settings.provider);
  const [model, setModel] = useState(settings.model);
  const [apiKeys, setApiKeys] = useState<Record<string, string>>({
    gemini: '',
    openai: '',
    anthropic: '',
    openrouter: '',
    custom: '',
  });
  const [apiBase, setApiBase] = useState(settings.api_base);
  const [notesDir, setNotesDir] = useState(settings.notes_dir);
  const [systemPrompt, setSystemPrompt] = useState(settings.system_prompt);
  const [remoteBackendUrl, setRemoteBackendUrl] = useState(getApiBaseUrl());
  const [saving, setSaving] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [liveModels, setLiveModels] = useState<string[]>([]);
  const [modelFilter, setModelFilter] = useState('');
  const [error, setError] = useState<string | null>(null);

  const presets = settings.presets[provider] || [];
  const displayedModels = (liveModels.length > 0 ? liveModels : presets).filter((m) =>
    !modelFilter.trim() || m.toLowerCase().includes(modelFilter.toLowerCase())
  );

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
        api_base: apiBase || undefined,
      });
      setLiveModels(res.models);
      if (res.models.length === 0) {
        setError('조회된 모델이 없습니다.');
      }
    } catch (err) {
      setError((err as Error).message || '모델 목록 불러오기 실패');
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
    setSaving(true);
    setError(null);
    const prevRemoteUrl = getApiBaseUrl();
    try {
      setApiBaseUrl(remoteBackendUrl);

      const keysToSend: Record<string, string> = {};
      for (const [k, v] of Object.entries(apiKeys)) {
        if (v.trim()) {
          keysToSend[k] = v.trim();
        }
      }

      const effectiveApiBase =
        provider === 'ollama' || provider === 'custom' ? apiBase : '';

      const updated = await updateSettings({
        provider,
        model,
        api_keys: Object.keys(keysToSend).length > 0 ? keysToSend : undefined,
        api_base: effectiveApiBase,
        notes_dir: notesDir,
        system_prompt: systemPrompt,
      });
      applyTheme(theme, true);
      onSaved(updated);
      onClose();
    } catch (err) {
      // Revert remote URL if save failed
      try {
        setApiBaseUrl(prevRemoteUrl);
      } catch {
        // ignore
      }
      setError((err as Error).message || '설정 저장에 실패했습니다.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <form
        onSubmit={handleSave}
        className="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-indigo-400" />
            <h2 className="text-sm font-semibold text-slate-100">
              AI 라우터 (LiteLLM) 및 환경 설정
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
              화면 테마 (눈 보호 팔레트 — 클릭 시 실시간 미리보기)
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
                      <div className="truncate font-medium">{opt.label}</div>
                      <div className="truncate text-[10px] text-slate-400">
                        {opt.description}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {opt.swatches.map((hex, i) => (
                        <span
                          key={i}
                          style={{ backgroundColor: hex }}
                          className="h-3.5 w-3.5 rounded-full border border-black/25 shadow-sm"
                        />
                      ))}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
          {/* Provider selection */}
          <div>
            <label className="mb-2 block font-medium text-slate-300">
              AI 제공자 (LiteLLM Provider)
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
                  {PROVIDERS.find((p) => p.id === provider)?.label} API 키
                </label>
                {settings.has_api_keys[provider] && (
                  <span className="text-[11px] text-emerald-400">
                    저장됨 ({settings.api_keys_masked[provider]})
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
                    ? '새 키를 입력하면 기존 키를 덮어씁니다 (비워두면 유지)'
                    : PROVIDERS.find((p) => p.id === provider)?.placeholder
                }
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
              />
              <p className="mt-1 text-[11px] text-slate-500">
                키는 내 PC의 <code className="text-slate-400">backend/data/settings.json</code>에만 로컬 저장됩니다.
              </p>
            </div>
          )}

          {/* Model input + live fetch + presets */}
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label className="font-medium text-slate-300">
                사용할 모델 (LiteLLM 모델명 — 직접 입력 가능)
              </label>
              <button
                type="button"
                onClick={handleFetchLiveModels}
                disabled={loadingModels}
                className="inline-flex items-center gap-1 rounded-md border border-indigo-500/40 bg-indigo-500/10 px-2 py-1 text-[11px] font-medium text-indigo-300 hover:bg-indigo-500/20 disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${loadingModels ? 'animate-spin' : ''}`} />
                {loadingModels ? '불러오는 중...' : 'API에서 실시간 모델 불러오기'}
              </button>
            </div>
            <input
              type="text"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="예: gemini/gemini-3.8-flash"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
            {liveModels.length > 8 && (
              <input
                type="text"
                value={modelFilter}
                onChange={(e) => setModelFilter(e.target.value)}
                placeholder={`불러온 ${liveModels.length}개 모델 검색 (예: flash, pro, 3.8)...`}
                className="mt-2 w-full rounded-md border border-slate-800 bg-slate-950/70 px-2.5 py-1.5 text-[11px] text-slate-200 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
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
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Optional API Base URL for Ollama / Custom */}
          {(provider === 'ollama' || provider === 'custom' || provider === 'openai') && (
            <div>
              <label className="mb-1.5 block font-medium text-slate-300">
                API Base URL (선택 — Ollama / LiteLLM 프록시용)
              </label>
              <input
                type="text"
                value={apiBase}
                onChange={(e) => setApiBase(e.target.value)}
                placeholder="예: http://localhost:11434"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
              />
            </div>
          )}

          {/* Local notes directory */}
          <div>
            <label className="mb-1.5 flex items-center gap-1.5 font-medium text-slate-300">
              <FolderOpen className="h-3.5 w-3.5 text-slate-400" />
              로컬 마크다운 노트 폴더 경로 (Obsidian 볼트 지정 가능)
            </label>
            <input
              type="text"
              value={notesDir}
              onChange={(e) => setNotesDir(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          {/* System prompt */}
          <div>
            <label className="mb-1.5 block font-medium text-slate-300">
              기본 시스템 프롬프트
            </label>
            <textarea
              rows={3}
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          {/* Remote Backend URL (for mobile / Android Capacitor) */}
          <div>
            <label className="mb-1.5 flex items-center gap-1.5 font-medium text-slate-300">
              <Server className="h-3.5 w-3.5 text-slate-400" />
              원격 백엔드 서버 주소 (선택 — 모바일/안드로이드 연결 시 사용)
            </label>
            <input
              type="text"
              value={remoteBackendUrl}
              onChange={(e) => setRemoteBackendUrl(e.target.value)}
              placeholder="기본값 비움 (현재 로컬 서버 사용)"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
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
            취소
          </button>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? '저장 중...' : '저장하고 바로 적용'}
          </button>
        </div>
      </form>
    </div>
  );
};
