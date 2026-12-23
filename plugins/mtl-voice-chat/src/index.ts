// Voice chat plugin entry: the app calls activate(host) once per page.
import type { MtlHost } from './hostTypes.ts';
import { VoicePanel } from './panel.ts';

/** Adds the 🎙 button and the panel; the returned cleanup stops any chat and removes them. */
export function activate(host: MtlHost): () => void {
  const panel = new VoicePanel(host);
  return () => panel.destroy();
}
