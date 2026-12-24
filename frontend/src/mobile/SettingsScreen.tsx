import { useEffect, useState } from 'react';
import { useT, useLang } from '../i18n/useT.ts';
import { setLang } from '../i18n/index.ts';
import { THEME_OPTIONS, applyTheme, getSavedTheme, type ThemeId } from '../utils/theme.ts';
import { getCapabilities, getDiagnostics } from '../api/client.ts';
import { setKeepScreenOn } from './bridge.ts';
import {
  loadMobileSettings,
  setForgottenCard,
  setKeepScreenOnSetting,
  setLineSpacing,
  setTextSize,
  type LineSpacing,
  type TextSize,
} from './settings.ts';

function Choice<T extends string>({
  label,
  value,
  options,
  onPick,
}: {
  label: string;
  value: T;
  options: { id: T; text: string }[];
  onPick: (v: T) => void;
}) {
  return (
    <fieldset className="mtl-setting">
      <legend className="mtl-h2">{label}</legend>
      <div className="mtl-choices">
        {options.map((o) => (
          <button
            key={o.id}
            type="button"
            className="mtl-choice"
            aria-pressed={o.id === value}
            onClick={() => onPick(o.id)}
          >
            {o.text}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

function Toggle({ label, on, onChange }: { label: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="mtl-setting mtl-toggle">
      <span>{label}</span>
      <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

export default function SettingsScreen() {
  const m = useT();
  const lang = useLang();
  const [s, setS] = useState(loadMobileSettings);
  const [theme, setTheme] = useState<ThemeId>(getSavedTheme);
  const [notesDir, setNotesDir] = useState('');
  const [version, setVersion] = useState('');
  const [diag, setDiag] = useState<'idle' | 'busy' | 'copied' | 'failed'>('idle');

  useEffect(() => {
    getCapabilities()
      .then((c) => setNotesDir(c.notes_dir ?? ''))
      .catch(() => {});
    getDiagnostics()
      .then((d) => setVersion(/^version:\s*(.+)$/m.exec(d.text)?.[1].trim() ?? ''))
      .catch(() => {});
  }, []);

  const copyDiag = async () => {
    setDiag('busy');
    try {
      const d = await getDiagnostics();
      await navigator.clipboard.writeText(d.text);
      setDiag('copied');
    } catch {
      setDiag('failed');
    }
  };

  return (
    <div data-testid="settings">
      <Choice<ThemeId>
        label={m.mobileSettingTheme}
        value={theme}
        options={THEME_OPTIONS.map((o) => ({ id: o.id, text: m[o.labelKey] }))}
        onPick={(v) => {
          applyTheme(v);
          setTheme(v);
        }}
      />
      <Choice<TextSize>
        label={m.mobileSettingTextSize}
        value={s.textSize}
        options={[
          { id: 's', text: m.mobileSizeS },
          { id: 'm', text: m.mobileSizeM },
          { id: 'l', text: m.mobileSizeL },
          { id: 'xl', text: m.mobileSizeXL },
        ]}
        onPick={(v) => {
          setTextSize(v);
          setS(loadMobileSettings());
        }}
      />
      <Choice<LineSpacing>
        label={m.mobileSettingLineSpacing}
        value={s.lineSpacing}
        options={[
          { id: '1.5', text: m.mobileSpacingTight },
          { id: '1.75', text: m.mobileSpacingNormal },
          { id: '2', text: m.mobileSpacingWide },
        ]}
        onPick={(v) => {
          setLineSpacing(v);
          setS(loadMobileSettings());
        }}
      />
      <Toggle
        label={m.mobileSettingKeepScreen}
        on={s.keepScreenOn}
        onChange={(on) => {
          setKeepScreenOnSetting(on);
          setKeepScreenOn(on);
          setS(loadMobileSettings());
        }}
      />
      <Toggle
        label={m.mobileSettingForgotten}
        on={s.forgottenCard}
        onChange={(on) => {
          setForgottenCard(on);
          setS(loadMobileSettings());
        }}
      />
      <section className="mtl-setting">
        <h2 className="mtl-h2">{m.mobileSettingNotesFolder}</h2>
        <p className="mtl-mono">{notesDir}</p>
        <p>{m.mobileSettingNotesFolderHelp}</p>
      </section>
      <Choice<'ko' | 'en'>
        label={m.mobileSettingLanguage}
        value={lang}
        options={[
          { id: 'ko', text: '한국어' },
          { id: 'en', text: 'English' },
        ]}
        onPick={setLang}
      />
      <section className="mtl-setting">
        <h2 className="mtl-h2">{m.mobileSettingAbout}</h2>
        {version ? <p>{m.mobileVersion(version)}</p> : null}
        <button type="button" className="mtl-mobile__btn mtl-mobile__btn--wide" onClick={() => void copyDiag()} data-testid="diag-copy">
          {diag === 'busy' ? m.diagCopying : m.diagCopy}
        </button>
        {diag === 'copied' ? <p>{m.diagCopied}</p> : null}
        {diag === 'failed' ? <p>{m.diagCopyFailed}</p> : null}
      </section>
    </div>
  );
}
