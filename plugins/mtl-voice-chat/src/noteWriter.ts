import type { MtlHost } from './hostTypes.ts';
import { str } from './i18n.ts';
import type { Lang } from './i18n.ts';
import { noteFileName, noteTitle, renderNote } from './transcript.ts';
import type { Turn } from './transcript.ts';

const MAX_NAME_TRIES = 20;

const isConflict = (e: unknown) => (e as { status?: number } | null)?.status === 409;

/** Saves the conversation note after every turn. One save at a time; survives 409 conflicts. */
export class NoteWriter {
  private _path: string | null = null;
  private mtime = 0;
  private nextN = 1;
  private queue: Promise<void> = Promise.resolve();

  private api: Pick<MtlHost['api'], 'createNote' | 'saveNote'>;
  private folder: string;
  private started: Date;
  private lang: Lang;
  private notify: (m: string) => void;

  constructor(
    api: Pick<MtlHost['api'], 'createNote' | 'saveNote'>,
    folder: string,
    started: Date,
    lang: Lang,
    notify: (m: string) => void,
  ) {
    this.api = api;
    this.folder = folder;
    this.started = started;
    this.lang = lang;
    this.notify = notify;
  }

  get path(): string | null {
    return this._path;
  }

  save(turns: Turn[], summary: string | null | 'failed' = null): Promise<void> {
    const run = this.queue.then(() => this.doSave(turns, summary));
    this.queue = run.catch(() => {});
    return run;
  }

  private async doSave(turns: Turn[], summary: string | null | 'failed'): Promise<void> {
    if (turns.length === 0) return;
    const content = renderNote(noteTitle(this.started, this.lang), turns, this.lang, summary);
    if (this._path === null) {
      await this.create(content);
      return;
    }
    try {
      const r = await this.api.saveNote(this._path, content, this.mtime);
      this._path = r.path;
      this.mtime = r.mtime ?? 0;
    } catch (e) {
      if (!isConflict(e)) throw e;
      this.notify(str(this.lang, 'noteMoved'));
      await this.create(content);
    }
  }

  private async create(content: string): Promise<void> {
    while (this.nextN <= MAX_NAME_TRIES) {
      const n = this.nextN++;
      try {
        const r = await this.api.createNote(`${this.folder}/${noteFileName(this.started, this.lang, n)}`, content);
        this._path = r.path;
        this.mtime = r.mtime ?? 0;
        return;
      } catch (e) {
        if (!isConflict(e)) throw e;
      }
    }
    throw new Error('could not find a free note name');
  }
}
