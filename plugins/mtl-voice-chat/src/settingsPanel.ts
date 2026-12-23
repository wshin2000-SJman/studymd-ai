// The voice settings form (opened with ⚙ in the panel). Engine settings live in the app's
// settings.json `voice` block; the save folder lives in this plugin's config.
import type { MtlHost, VoiceSettings } from './hostTypes.ts';
import { str } from './i18n.ts';
import type { StrKey } from './i18n.ts';
import { C, button, h, input } from './dom.ts';
import { clampSpeed, cleanFolder, engineProblem, folderFromConfig } from './voiceUi.ts';
import { defaultFolder } from './transcript.ts';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e ?? ''));

type Draft = {
  voice: VoiceSettings;
  key: string;
  hasLocalKey: boolean;
  hasKey: Record<string, boolean>;
  folder: string;
};

export class SettingsView {
  readonly root = h('div', { display: 'flex', flexDirection: 'column', gap: '8px' });
  private host: MtlHost;
  private onClose: () => void;
  private draft: Draft | null = null;
  private error = '';
  private saving = false;

  constructor(host: MtlHost, onClose: () => void) {
    this.host = host;
    this.onClose = onClose;
  }

  async load(): Promise<void> {
    this.draft = null;
    this.error = '';
    this.render();
    try {
      const [s, cfg] = await Promise.all([this.host.api.getVoiceSettings(), this.host.config.get()]);
      this.draft = {
        voice: { ...s.voice },
        key: '',
        hasLocalKey: s.hasLocalKey,
        hasKey: s.hasKey,
        folder: folderFromConfig(cfg) ?? defaultFolder(this.host.lang()),
      };
    } catch (e) {
      this.error = `${this.t('settingsLoadFailed')}: ${errText(e)}`;
    }
    this.render();
  }

  render(): void {
    const t = (k: StrKey) => this.t(k);
    this.root.replaceChildren();
    this.root.append(h('div', { fontSize: '12px', fontWeight: '600', color: C.bright }, t('settings')));
    const d = this.draft;
    if (!d) {
      if (this.error) this.root.append(h('div', { color: C.danger, fontSize: '11px' }, this.error));
      else this.root.append(h('div', { color: C.dim, fontSize: '11px' }, '…'));
      const back = button(t('close'));
      back.addEventListener('click', () => this.onClose());
      this.root.append(back);
      return;
    }

    const engine = h('select', {
      width: '100%',
      background: C.bg2,
      border: `1px solid ${C.border}`,
      borderRadius: '6px',
      color: C.bright,
      fontSize: '12px',
      padding: '3px 4px',
    });
    const engines: [string, string][] = [
      ['openai', 'OpenAI'],
      ['gemini', 'Gemini'],
      ['local', t('engineLocal')],
    ];
    for (const [v, label] of engines) {
      const o = h('option', {}, label);
      o.value = v;
      engine.append(o);
    }
    engine.value = d.voice.engine;
    engine.addEventListener('change', () => {
      d.voice.engine = engine.value;
      this.render();
    });
    this.root.append(field(t('engine'), engine));

    const problem = engineProblem(d.voice, d.hasKey);
    if (problem) {
      const warn = h('div', { color: C.warn, fontSize: '11px' }, t(problem));
      warn.dataset.role = 'engine-problem';
      this.root.append(warn);
    }

    const voice = textInput(d.voice.voice, t('defaultHint'), (v) => (d.voice.voice = v));
    this.root.append(field(t('voice'), voice));

    const speed = input('number');
    speed.min = '0.5';
    speed.max = '2';
    speed.step = '0.1';
    speed.value = String(d.voice.speed);
    speed.addEventListener('input', () => (d.voice.speed = speed.value.trim() === '' ? Number.NaN : Number(speed.value)));
    this.root.append(field(t('speed'), speed));

    if (d.voice.engine === 'local') {
      const base = textInput(d.voice.local_base, 'http://127.0.0.1:8880', (v) => (d.voice.local_base = v));
      this.root.append(field(t('localBase'), base));
      const key = input('password');
      key.autocomplete = 'off';
      key.placeholder = d.hasLocalKey ? t('keySaved') : t('keyNone');
      key.value = d.key;
      key.addEventListener('input', () => (d.key = key.value));
      this.root.append(field(t('localKey'), key));
      this.root.append(field(t('sttModel'), textInput(d.voice.stt_model, t('defaultHint'), (v) => (d.voice.stt_model = v))));
      this.root.append(field(t('ttsModel'), textInput(d.voice.tts_model, t('defaultHint'), (v) => (d.voice.tts_model = v))));
    }

    const barge = h('input');
    barge.type = 'checkbox';
    barge.checked = d.voice.barge_in;
    barge.addEventListener('change', () => (d.voice.barge_in = barge.checked));
    const bargeRow = h('label', { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: C.text, cursor: 'pointer' });
    bargeRow.append(barge, document.createTextNode(t('bargeIn')));
    this.root.append(bargeRow, h('div', { color: C.dim, fontSize: '11px', marginTop: '-4px' }, t('bargeInHint')));

    this.root.append(field(t('folderLabel'), textInput(d.folder, defaultFolder(this.host.lang()), (v) => (d.folder = v))));

    if (this.error) this.root.append(h('div', { color: C.danger, fontSize: '11px' }, this.error));

    const row = h('div', { display: 'flex', justifyContent: 'flex-end', gap: '6px' });
    const cancel = button(t('cancel'));
    cancel.addEventListener('click', () => this.onClose());
    const save = button(t('save'), true);
    save.disabled = this.saving;
    save.addEventListener('click', () => void this.save());
    row.append(cancel, save);
    this.root.append(row);
  }

  private async save(): Promise<void> {
    const d = this.draft;
    if (!d || this.saving) return;
    const folder = cleanFolder(d.folder, this.host.lang());
    if (folder === null) {
      this.error = this.t('folderInvalid');
      this.render();
      return;
    }
    this.saving = true;
    this.error = '';
    this.render();
    try {
      // The whole block: the server resets fields that are left out. Empty key = keep the saved one.
      const voice: VoiceSettings = {
        engine: d.voice.engine,
        voice: d.voice.voice.trim(),
        speed: clampSpeed(d.voice.speed),
        local_base: d.voice.local_base.trim(),
        stt_model: d.voice.stt_model.trim(),
        tts_model: d.voice.tts_model.trim(),
        barge_in: d.voice.barge_in,
      };
      await this.host.api.setVoiceSettings(voice, d.key ? d.key : undefined);
      const cfg = await this.host.config.get();
      const base = cfg && typeof cfg === 'object' ? (cfg as Record<string, unknown>) : {};
      await this.host.config.set({ ...base, folder });
      this.saving = false;
      this.host.notify(this.t('settingsSaved'));
      this.onClose();
    } catch (e) {
      this.saving = false;
      this.error = `${this.t('settingsSaveFailed')}: ${errText(e)}`;
      this.render();
    }
  }

  private t(k: StrKey): string {
    return str(this.host.lang(), k);
  }
}

function field(label: string, control: HTMLElement): HTMLElement {
  const wrap = h('label', { display: 'flex', flexDirection: 'column', gap: '2px', fontSize: '11px', color: C.dim });
  wrap.append(document.createTextNode(label), control);
  return wrap;
}

function textInput(value: string, placeholder: string, onInput: (v: string) => void): HTMLInputElement {
  const i = input();
  i.value = value;
  i.placeholder = placeholder;
  i.addEventListener('input', () => onInput(i.value));
  return i;
}
