/**
 * "Restore this version" in Previous versions: ask first; unsaved typing is saved first, and if
 * that fails (or new typing arrived meanwhile) nothing is restored, so no typing can be lost.
 */
export type RestoreFlowResult = 'cancelled' | 'save_failed' | 'restored' | 'failed';

export async function restoreVersionFlow(deps: {
  confirm: () => boolean;
  hasUnsavedEdits: () => boolean;
  saveFirst: () => Promise<'saved' | 'skipped' | 'failed'>;
  restore: () => Promise<'restored' | 'failed'>;
}): Promise<RestoreFlowResult> {
  if (!deps.confirm()) return 'cancelled';
  if (deps.hasUnsavedEdits()) {
    const saved = await deps.saveFirst();
    if (saved === 'failed' || deps.hasUnsavedEdits()) return 'save_failed';
  }
  return deps.restore();
}
