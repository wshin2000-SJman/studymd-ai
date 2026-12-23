/** Browser side of plugin safe mode (S-L5): the storage and the server copy of the start count. */
import { putUiState } from '../api/client';
import { START_FAILURES_KEY, pluginsChanged } from './safeMode';

export function pluginStartStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Puts the plugin start count on the server too (ui-state), waiting at most 2 s. */
export async function sharePluginStartCount(store: Storage | null, keepalive = false): Promise<void> {
  const value = store?.getItem(START_FAILURES_KEY);
  if (value == null) return;
  await Promise.race([
    putUiState({ [START_FAILURES_KEY]: { value, at: Date.now() } }, keepalive).catch(() => undefined),
    new Promise((r) => setTimeout(r, 2_000)),
  ]);
}

/** A plugin was turned on or off, installed or removed: earlier failed starts no longer count. */
export function resetPluginStartCount(): void {
  const store = pluginStartStorage();
  pluginsChanged(store);
  void sharePluginStartCount(store);
}
