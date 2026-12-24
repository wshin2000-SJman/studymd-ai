/**
 * Phone-wide note safety objects. The phone page never runs the desktop App, so these are the
 * only SaveQueue and the only DraftJournal on the page (CLAUDE.md: DraftJournal is the only
 * writer of drafts). Every save, rename, move and delete of the phone UI goes through
 * `phoneSaveQueue`, one at a time.
 */
import { useSyncExternalStore } from 'react';
import { getErrorStatus, getNote, putDraftKeepalive, serverDraftStore } from '../api/client.ts';
import { DraftJournal, draftKey, type Recoverable } from '../utils/drafts.ts';
import { idbDraftStore } from '../utils/draftStoreIdb.ts';
import { toEditorText } from '../utils/noteSafety.ts';
import { SaveQueue } from '../utils/saveQueue.ts';

export const phoneSaveQueue = new SaveQueue();
export const phoneJournal = new DraftJournal([idbDraftStore, serverDraftStore], undefined, putDraftKeepalive);
export const draftStores = [idbDraftStore, serverDraftStore];

/** Drafts put off with "Later": not asked again this run, except when that note is opened for editing. */
export const postponedDrafts = new Set<string>();

export function askAgainWhenOpened(path: string): void {
  for (const key of postponedDrafts) {
    if (key.slice(key.indexOf('\n') + 1) === path) postponedDrafts.delete(key);
  }
}

/** Reads a note for the draft check: null when it is gone (404); other errors throw. */
export async function readNoteForDraft(path: string): Promise<{ text: string; hash: string } | null> {
  try {
    const n = await getNote(path);
    return { text: toEditorText(n.content), hash: n.hash ?? '' };
  } catch (err) {
    if (getErrorStatus(err) === 404) return null;
    throw err;
  }
}

export const removeDraft = (rootId: string, path: string, texts: string[]) => phoneJournal.remove(rootId, path, texts);

// Drafts waiting for the recovery prompt (shared by the start-up scan and the edit screen).
let items: Recoverable[] = [];
const listeners = new Set<() => void>();
function emit() {
  for (const l of listeners) l();
}

export const recoveryQueue = {
  add(found: Recoverable[]): void {
    if (found.length === 0) return;
    const known = new Set(items.map((r) => draftKey(r.draft.rootId, r.draft.path)));
    const fresh = found.filter((r) => !known.has(draftKey(r.draft.rootId, r.draft.path)));
    if (fresh.length === 0) return;
    items = [...items, ...fresh];
    emit();
  },
  finish(item: Recoverable): void {
    items = items.filter((r) => r !== item);
    emit();
  },
  replace(item: Recoverable, next: Recoverable): void {
    items = items.map((r) => (r === item ? next : r));
    emit();
  },
  get(): Recoverable[] {
    return items;
  },
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};

export function useRecoveryItems(): Recoverable[] {
  return useSyncExternalStore(recoveryQueue.subscribe, recoveryQueue.get);
}
