// Loads enabled web plugins into this page, one after another.
// A plugin that fails to import or activate is reported and skipped; the rest still load.
import type { InstalledPlugin } from '../types.ts';
import { pluginEntryUrl, type MtlHost } from './host.ts';

export type PluginModule = {
  activate(host: MtlHost): void | (() => void) | Promise<void | (() => void)>;
};

const ACTIVATE_TIMEOUT_MS = 10_000;

/** Resolves like `work`, or rejects after `ms` so one stuck plugin cannot hold up the rest. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`activate() did not finish in ${ms} ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Returns the ids of the plugins that activated. */
export async function loadPlugins(
  list: InstalledPlugin[],
  importer: (url: string) => Promise<PluginModule>,
  makeHost: (p: InstalledPlugin) => MtlHost,
  onError: (p: InstalledPlugin, err: unknown) => void,
  activateTimeoutMs = ACTIVATE_TIMEOUT_MS,
): Promise<string[]> {
  const loaded: string[] = [];
  for (const p of list) {
    if (!p.enabled || p.kind !== 'web') continue;
    try {
      const mod = await importer(pluginEntryUrl(p));
      if (typeof mod?.activate !== 'function') throw new Error('activate() is missing');
      await withTimeout(Promise.resolve(mod.activate(makeHost(p))), activateTimeoutMs);
      loaded.push(p.id);
    } catch (err) {
      onError(p, err);
    }
  }
  return loaded;
}
