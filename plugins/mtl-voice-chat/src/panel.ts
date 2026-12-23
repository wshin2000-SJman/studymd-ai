// The 🎙 button in the app header and the floating voice chat panel.
import type { MtlHost } from './hostTypes.ts';
import { str } from './i18n.ts';
import type { Lang, StrKey } from './i18n.ts';
import { C, button, h } from './dom.ts';
import { MicEars } from './ears.ts';
import { AudioMouth } from './mouth.ts';
import { BeepCues } from './cues.ts';
import { NoteWriter } from './noteWriter.ts';
import { VoiceSession } from './session.ts';
import type { State } from './session.ts';
import { SettingsView } from './settingsPanel.ts';
import { defaultFolder } from './transcript.ts';
import { StartError, folderFromConfig, stateKey } from './voiceUi.ts';

const RUNNING: State[] = ['starting', 'listening', 'transcribing', 'thinking', 'speaking', 'ending'];

/** The folder from the plugin config; on first start, the default for the current language is stored. */
async function chatFolder(host: MtlHost, lang: Lang): Promise<string> {
  let cfg: unknown = null;
  try {
    cfg = await host.config.get();
  } catch {
    // unreadable config: use the default, don't overwrite
    return defaultFolder(lang);
  }
  const saved = folderFromConfig(cfg);
  if (saved) return saved;
  const folder = defaultFolder(lang);
  const base = cfg && typeof cfg === 'object' ? (cfg as Record<string, unknown>) : {};
  await host.config.set({ ...base, folder }).catch(() => {});
  return folder;
}

export class VoicePanel {
  private host: MtlHost;
  private btn: HTMLButtonElement;
  private panel = h('div', {
    position: 'fixed',
    right: '16px',
    bottom: '16px',
    width: '320px',
    maxHeight: 'calc(100vh - 32px)',
    overflowY: 'auto',
    boxSizing: 'border-box',
    zIndex: '60',
    display: 'none',
    flexDirection: 'column',
    gap: '8px',
    padding: '12px',
    background: C.bg,
    border: `1px solid ${C.border}`,
    borderRadius: '12px',
    boxShadow: '0 10px 30px rgba(0,0,0,0.45)',
    color: C.text,
    fontSize: '12px',
    fontFamily: 'inherit',
  });
  private mouth = new AudioMouth();
  private cueCtx: AudioContext | null = null;
  private session: VoiceSession | null = null;
  private writer: NoteWriter | null = null;
  private settings: SettingsView;
  private showSettings = false;
  /** Bumped by each start and by End before the session exists, so a stale start stops itself. */
  private startToken = 0;
  private view: { state: State; me: string; ai: string; message: string; notePath: string | null } = {
    state: 'idle',
    me: '',
    ai: '',
    message: '',
    notePath: null,
  };
  private stopLang: () => void;

  constructor(host: MtlHost) {
    this.host = host;
    this.btn = h('button', {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '4px',
      borderRadius: '8px',
      border: `1px solid ${C.border}`,
      background: C.bg2,
      padding: '5px 9px',
      fontSize: '12px',
      fontWeight: '500',
      color: C.dim,
      cursor: 'pointer',
    });
    this.btn.type = 'button';
    this.btn.dataset.plugin = 'mtl-voice-chat';
    this.btn.addEventListener('click', () => this.onButton());
    this.panel.dataset.plugin = 'mtl-voice-chat';
    this.settings = new SettingsView(host, () => {
      this.showSettings = false;
      this.render();
    });
    host.slots.header.appendChild(this.btn);
    host.slots.overlay.appendChild(this.panel);
    this.stopLang = host.onLangChange(() => this.render());
    this.render();
  }

  destroy(): void {
    this.stopLang();
    this.startToken++;
    void this.session?.stop();
    this.mouth.stopAll();
    if (this.cueCtx && this.cueCtx.state !== 'closed') void this.cueCtx.close().catch(() => {});
    this.btn.remove();
    this.panel.remove();
  }

  private t(k: StrKey): string {
    return str(this.host.lang(), k);
  }

  private running(): boolean {
    return RUNNING.includes(this.view.state);
  }

  private onButton(): void {
    if (this.running()) {
      this.panel.style.display = 'flex';
      return;
    }
    this.start();
  }

  /** Runs inside the click: the audio contexts and the <audio> element are unlocked here (Safari). */
  private start(): void {
    this.showSettings = false;
    this.view = { state: 'starting', me: '', ai: '', message: '', notePath: null };
    this.panel.style.display = 'flex';
    this.render();
    if (typeof AudioContext !== 'function') {
      this.failStart(new StartError('unsupported', this.t('unsupported')));
      return;
    }
    let vadCtx: AudioContext;
    try {
      vadCtx = new AudioContext();
      if (!this.cueCtx || this.cueCtx.state === 'closed') this.cueCtx = new AudioContext();
    } catch {
      this.failStart(new StartError('unsupported', this.t('unsupported')));
      return;
    }
    void vadCtx.resume().catch(() => {});
    void this.cueCtx.resume().catch(() => {});
    this.mouth.unlock();
    const token = ++this.startToken;
    this.session = null;
    this.run(token, vadCtx, this.cueCtx).catch((e) => {
      void vadCtx.close().catch(() => {});
      if (token !== this.startToken) return;
      const msg = `${this.t('startFailed')}: ${e instanceof Error ? e.message : String(e)}`;
      this.failStart(new StartError('unsupported', msg));
    });
  }

  private async run(token: number, vadCtx: AudioContext, cueCtx: AudioContext): Promise<void> {
    const host = this.host;
    const lang = host.lang();
    const folder = await chatFolder(host, lang);
    let bargeIn = true;
    try {
      bargeIn = (await host.api.getVoiceSettings()).voice.barge_in !== false;
    } catch {
      // keep the default
    }
    if (token !== this.startToken) {
      void vadCtx.close().catch(() => {}); // ended before the session existed
      return;
    }
    const ears = new MicEars(vadCtx, lang);
    const writer = new NoteWriter(host.api, folder, new Date(), lang, (m) => host.notify(m));
    const session = new VoiceSession({
      api: host.api,
      ears,
      mouth: this.mouth,
      cues: new BeepCues(cueCtx),
      writer,
      lang,
      bargeIn,
      notify: (m) => host.notify(m),
      onState: (s, last) => {
        if (this.session !== session) return;
        this.onState(s, last);
      },
    });
    this.writer = writer;
    this.session = session;
    await session.start();
    if (this.session === session && session.state === 'ended' && ears.error) {
      this.view.message = ears.error.message;
      this.render();
    }
  }

  private end(): void {
    if (this.session) {
      void this.session.stop();
      return;
    }
    this.startToken++; // still preparing: cancel the start
    this.view.state = 'ended';
    this.render();
  }

  private failStart(e: StartError): void {
    this.view.state = 'ended';
    this.view.message = e.message;
    this.render();
  }

  private onState(s: State, last?: { me?: string; ai?: string }): void {
    this.view.state = s;
    if (last?.me !== undefined) {
      this.view.me = last.me;
      this.view.ai = last.ai ?? '';
    }
    if (s === 'ended') this.finished();
    this.render();
  }

  private finished(): void {
    this.mouth.stopAll();
    const path = this.writer?.path ?? null;
    if (path === null) return;
    this.view.notePath = path;
    this.host.notify(this.t('saved'));
    void this.host.refreshNotes().catch(() => {});
  }

  private render(): void {
    const t = (k: StrKey) => this.t(k);
    const running = this.running();
    // Header button: shows that a chat is on even while the panel is hidden.
    this.btn.textContent = running ? `🎙 ● ${t('button')}` : `🎙 ${t('button')}`;
    this.btn.title = t('button');
    this.btn.setAttribute('aria-label', t('button'));
    this.btn.style.color = running ? C.bright : C.dim;
    this.btn.style.borderColor = running ? C.accent : C.border;

    const p = this.panel;
    p.replaceChildren();
    const top = h('div', { display: 'flex', alignItems: 'center', gap: '6px' });
    top.append(h('div', { flex: '1', fontWeight: '600', color: C.bright, fontSize: '12px' }, `🎙 ${t('title')}`));
    const gear = iconButton('⚙', t('settings'));
    gear.addEventListener('click', () => {
      this.showSettings = !this.showSettings;
      if (this.showSettings) void this.settings.load();
      this.render();
    });
    const x = iconButton('✕', t('close'));
    x.addEventListener('click', () => {
      this.panel.style.display = 'none';
    });
    top.append(gear, x);
    p.append(top);

    if (this.showSettings) {
      this.settings.render();
      p.append(this.settings.root);
      return;
    }

    const key = stateKey(this.view.state);
    const status = h('div', { display: 'flex', alignItems: 'center', gap: '6px', color: C.bright, fontSize: '12px' });
    status.dataset.role = 'state';
    status.dataset.state = this.view.state;
    const dot = h('span', {
      width: '8px',
      height: '8px',
      borderRadius: '50%',
      background: this.view.state === 'listening' ? '#10b981' : running ? C.accent : C.border,
      flex: 'none',
    });
    status.append(dot, document.createTextNode(key ? t(key) : ''));
    p.append(status);

    if (this.view.message) p.append(h('div', { color: C.warn, fontSize: '11px', lineHeight: '1.5' }, this.view.message));
    const lang = this.host.lang();
    if (this.view.me) p.append(line(`${str(lang, 'me')}: ${this.view.me}`, C.text));
    if (this.view.ai) p.append(line(`${str(lang, 'ai')}: ${this.view.ai}`, C.dim));

    const row = h('div', { display: 'flex', justifyContent: 'flex-end', gap: '6px' });
    if (running) {
      const end = button(t('end'), true);
      end.dataset.role = 'end';
      end.disabled = this.view.state === 'ending';
      end.style.opacity = end.disabled ? '0.5' : '1';
      end.addEventListener('click', () => this.end());
      row.append(end);
    } else {
      const path = this.view.notePath;
      if (path) {
        const open = button(t('openNote'), true);
        open.dataset.role = 'open-note';
        open.addEventListener('click', () => {
          this.panel.style.display = 'none';
          void this.host.openNote(path);
        });
        row.append(open);
      }
      const close = button(t('close'));
      close.addEventListener('click', () => {
        this.panel.style.display = 'none';
      });
      row.append(close);
    }
    p.append(row);
  }
}

function iconButton(text: string, title: string): HTMLButtonElement {
  const b = h('button', {
    border: 'none',
    background: 'transparent',
    color: C.dim,
    cursor: 'pointer',
    fontSize: '13px',
    padding: '0 4px',
  }, text);
  b.type = 'button';
  b.title = title;
  b.setAttribute('aria-label', title);
  return b;
}

/** A question or answer, at most 4 lines. */
function line(text: string, color: string): HTMLElement {
  return h('div', {
    color,
    fontSize: '12px',
    lineHeight: '1.5',
    display: '-webkit-box',
    webkitLineClamp: '4',
    webkitBoxOrient: 'vertical',
    overflow: 'hidden',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  } as Partial<CSSStyleDeclaration>, text);
}
