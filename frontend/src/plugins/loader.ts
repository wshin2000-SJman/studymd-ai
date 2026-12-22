// Loads enabled web plugins into this page, one after another.
// A plugin that fails to import or activate is reported and skipped; the rest still load.
import type { InstalledPlugin } from '../types.ts';
import { pluginEntryUrl, type MtlHost } from './host.ts';

export type PluginModule = {
  activate(host: MtlHost): void | (() => void) | Promise<void | (() => void)>;
};

/** Returns the ids of the plugins that activated. */
export async function loadPlugins(
  list: InstalledPlugin[],
  importer: (url: string) => Promise<PluginModule>,
  makeHost: (p: InstalledPlugin) => MtlHost,
  onError: (p: InstalledPlugin, err: unknown) => void,
): Promise<string[]> {
  const loaded: string[] = [];
  for (const p of list) {
    if (!p.enabled || p.kind !== 'web') continue;
    try {
      const mod = await importer(pluginEntryUrl(p));
      if (typeof mod?.activate !== 'function') throw new Error('activate() is missing');
      await mod.activate(makeHost(p));
      loaded.push(p.id);
    } catch (err) {
      onError(p, err);
    }
  }
  return loaded;
}
