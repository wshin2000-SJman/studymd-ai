import React, { useCallback, useEffect, useState } from 'react';
import { Download, Package, RefreshCw, Trash2 } from 'lucide-react';
import {
  getPluginCatalog,
  installPlugin,
  listPlugins,
  removePlugin,
  setPluginEnabled,
} from '../api/client';
import { useLang, useT } from '../i18n/useT';
import { resetPluginStartCount } from '../utils/pluginStart';
import type { CatalogPlugin, InstalledPlugin } from '../types';

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Settings "플러그인" section. Actions apply at once (not on the modal's Save);
 * the official list is fetched from GitHub only when the user presses the button.
 */
export const PluginsSection: React.FC = () => {
  const tr = useT();
  const lang = useLang();
  const [installed, setInstalled] = useState<InstalledPlugin[] | null>(null);
  const [catalog, setCatalog] = useState<CatalogPlugin[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needsReload, setNeedsReload] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setInstalled((await listPlugins()).plugins);
    } catch (err) {
      setInstalled([]);
      setError(errorText(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try {
      await action();
      setNeedsReload(true);
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const showCatalog = async () => {
    setBusy('catalog');
    setError(null);
    try {
      setCatalog(await getPluginCatalog());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const install = (c: CatalogPlugin) =>
    run(`install:${c.id}`, async () => {
      await installPlugin(c.id);
      resetPluginStartCount();
      setCatalog((list) =>
        list?.map((x) => (x.id === c.id ? { ...x, installed_version: x.version, update_available: false } : x)) ?? list
      );
    });

  const remove = (p: InstalledPlugin) => {
    if (!window.confirm(tr.pluginsRemoveConfirm(p.name[lang] || p.id))) return;
    void run(`remove:${p.id}`, async () => {
      await removePlugin(p.id);
      resetPluginStartCount();
      setCatalog((list) =>
        list?.map((x) => (x.id === p.id ? { ...x, installed_version: null, update_available: false } : x)) ?? list
      );
    });
  };

  const button =
    'flex shrink-0 items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[11px] text-slate-200 hover:border-slate-500 disabled:opacity-50';

  return (
    <div>
      <label className="mb-2 flex items-center gap-1.5 font-medium text-slate-300">
        <Package className="h-3.5 w-3.5 text-indigo-400" />
        {tr.pluginsTitle}
      </label>

      <div className="space-y-1.5">
        {installed !== null && installed.length === 0 && (
          <p className="text-[11px] text-slate-500">{tr.pluginsNoneInstalled}</p>
        )}
        {installed?.map((p) => (
          <div
            key={p.id}
            className="flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-950/60 px-3 py-2"
          >
            <input
              type="checkbox"
              checked={p.enabled}
              disabled={busy !== null}
              onChange={(e) => {
                const enabled = e.target.checked;
                void run(`enabled:${p.id}`, async () => {
                  await setPluginEnabled(p.id, enabled);
                  resetPluginStartCount();
                });
              }}
              aria-label={p.name[lang] || p.id}
              className="h-3.5 w-3.5 accent-indigo-500"
            />
            <span className="min-w-0 flex-1 truncate text-slate-200">
              {p.name[lang] || p.id} <span className="text-[10px] text-slate-500">{p.version}</span>
            </span>
            <button type="button" className={button} disabled={busy !== null} onClick={() => remove(p)}>
              <Trash2 className="h-3 w-3" />
              {tr.pluginsRemove}
            </button>
          </div>
        ))}
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="button" className={button} disabled={busy !== null} onClick={() => void showCatalog()}>
          {busy === 'catalog' ? <RefreshCw className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
          {tr.pluginsCatalogButton}
        </button>
        <span className="text-[10px] text-slate-500">{tr.pluginsCatalogNote}</span>
      </div>

      {catalog !== null && (
        <div className="mt-2 space-y-1.5">
          {catalog.length === 0 && <p className="text-[11px] text-slate-500">{tr.pluginsCatalogEmpty}</p>}
          {catalog.map((c) => (
            <div key={c.id} className="flex items-start gap-2 rounded-lg border border-slate-800 px-3 py-2">
              <span className="min-w-0 flex-1">
                <span className="block text-slate-200">
                  {c.name[lang] || c.id} <span className="text-[10px] text-slate-500">{c.version}</span>
                </span>
                {(c.description[lang] || '') !== '' && (
                  <span className="block text-[10px] text-slate-400">{c.description[lang]}</span>
                )}
              </span>
              {!c.compatible ? (
                <span className="shrink-0 text-[10px] text-amber-400">{tr.pluginsNeedsAppUpdate}</span>
              ) : c.installed_version === null || c.update_available ? (
                <button type="button" className={button} disabled={busy !== null} onClick={() => void install(c)}>
                  {busy === `install:${c.id}` && <RefreshCw className="h-3 w-3 animate-spin" />}
                  {c.installed_version === null ? tr.pluginsInstall : tr.pluginsUpdate(c.version)}
                </button>
              ) : (
                <span className="shrink-0 text-[10px] text-slate-500">{tr.pluginsInstalled}</span>
              )}
            </div>
          ))}
        </div>
      )}

      {error && <p className="mt-2 break-all text-[11px] text-rose-400">{error}</p>}

      {needsReload && (
        <div className="mt-2 flex items-center gap-2 text-[11px] text-slate-300">
          <span>{tr.pluginsReloadNote}</span>
          <button type="button" className={button} onClick={() => window.location.reload()}>
            {tr.pluginsReloadButton}
          </button>
        </div>
      )}
    </div>
  );
};
