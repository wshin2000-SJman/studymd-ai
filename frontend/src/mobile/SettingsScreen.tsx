import { useCallback, useEffect, useState } from 'react';
import { useT, useLang } from '../i18n/useT.ts';
import { setLang } from '../i18n/index.ts';
import { THEME_OPTIONS, applyTheme, getSavedTheme, type ThemeId } from '../utils/theme.ts';
import {
  disconnectGoogleDrive,
  getCapabilities,
  getDiagnostics,
  getSyncStatus,
  startGoogleDriveOAuth,
  triggerSyncNow,
  type SyncStatus,
} from '../api/client.ts';
import { inShell, setKeepScreenOn } from './bridge.ts';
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

export default function SettingsScreen({ onSynced }: { onSynced?: () => void } = {}) {
  const m = useT();
  const lang = useLang();
  const [s, setS] = useState(loadMobileSettings);
  const [theme, setTheme] = useState<ThemeId>(getSavedTheme);
  const [notesDir, setNotesDir] = useState('');
  const [diag, setDiag] = useState<'idle' | 'busy' | 'copied' | 'failed'>('idle');
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [waitingOAuth, setWaitingOAuth] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  const loadSync = useCallback(async () => {
    try {
      const st = await getSyncStatus();
      setSyncStatus(st);
      if (st.connected && !st.reconnect_needed) setWaitingOAuth(false);
      // "Connect again" has its own notice.
      setSyncError(st.reconnect_needed ? null : st.last_error);
    } catch {
      // ignore if sync endpoint unavailable
    }
  }, []);

  useEffect(() => {
    getCapabilities()
      .then((c) => setNotesDir(c.notes_dir ?? ''))
      .catch(() => {});
    void loadSync();
  }, [loadSync]);

  // Refresh sync connection state automatically when returning from the browser after OAuth.
  useEffect(() => {
    if (!waitingOAuth) return;
    const onVis = () => {
      if (document.visibilityState === 'visible') void loadSync();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [waitingOAuth, loadSync]);

  const handleConnectDrive = async () => {
    setSyncBusy(true);
    setSyncError(null);
    try {
      const { auth_url } = await startGoogleDriveOAuth();
      setWaitingOAuth(true);
      if (inShell()) {
        // Handed to the system browser by ShellUrls.classify (Action.External).
        window.location.href = auth_url;
      } else {
        window.open(auth_url, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
      setSyncError((err as Error).message || String(err));
    } finally {
      setSyncBusy(false);
    }
  };

  const handleSyncNow = async () => {
    setSyncBusy(true);
    setSyncError(null);
    try {
      const { summary } = await triggerSyncNow();
      await loadSync();
      if (summary.downloaded > 0 || summary.conflicts > 0 || summary.trashed_local > 0) {
        onSynced?.();
      }
    } catch (err) {
      setSyncError((err as Error).message || String(err));
      await loadSync();
    } finally {
      setSyncBusy(false);
    }
  };

  const handleDisconnectDrive = async () => {
    setSyncBusy(true);
    setSyncError(null);
    try {
      await disconnectGoogleDrive();
      setWaitingOAuth(false);
      await loadSync();
    } catch (err) {
      setSyncError((err as Error).message || String(err));
    } finally {
      setSyncBusy(false);
    }
  };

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
          // Turning it on takes effect in the reader (it keeps the screen on while reading).
          if (!on) setKeepScreenOn(false);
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
      <section className="mtl-setting" data-testid="mobile-sync">
        <h2 className="mtl-h2">{m.syncTitle}</h2>
        <p>{m.syncSubtitle}</p>
        {syncStatus && !syncStatus.configured ? <p>{m.syncNotConfigured}</p> : null}
        {syncStatus?.connected ? (
          <>
            <p>{m.syncConnectedAs(syncStatus.account_email)}</p>
            {syncStatus.reconnect_needed ? <p role="alert">{m.syncReconnectNeeded}</p> : null}
            <div className="mtl-choices">
              {syncStatus.reconnect_needed ? (
                <button
                  type="button"
                  className="mtl-mobile__btn mtl-mobile__btn--wide"
                  disabled={syncBusy}
                  onClick={() => void handleConnectDrive()}
                  data-testid="sync-reconnect"
                >
                  {m.syncReconnect}
                </button>
              ) : null}
              <button
                type="button"
                className="mtl-mobile__btn mtl-mobile__btn--wide"
                disabled={syncBusy || syncStatus.syncing || syncStatus.reconnect_needed}
                onClick={() => void handleSyncNow()}
                data-testid="sync-now"
              >
                {syncBusy || syncStatus.syncing ? m.syncSyncing : m.syncNow}
              </button>
              <button
                type="button"
                className="mtl-mobile__btn mtl-mobile__btn--wide"
                disabled={syncBusy || syncStatus.syncing}
                onClick={() => void handleDisconnectDrive()}
                data-testid="sync-disconnect"
              >
                {m.syncDisconnect}
              </button>
            </div>
          </>
        ) : (
          <div className="mtl-choices">
            <button
              type="button"
              className="mtl-mobile__btn mtl-mobile__btn--wide"
              disabled={syncBusy || !syncStatus?.configured}
              onClick={() => void handleConnectDrive()}
              data-testid="sync-connect"
            >
              {m.syncConnect}
            </button>
            {waitingOAuth ? (
              <button
                type="button"
                className="mtl-mobile__btn mtl-mobile__btn--wide"
                disabled={syncBusy}
                onClick={() => void loadSync()}
              >
                {m.syncRefreshStatus}
              </button>
            ) : null}
          </div>
        )}
        {waitingOAuth && !syncStatus?.connected ? <p>{m.syncConnecting}</p> : null}
        {syncStatus?.last_sync_at ? (
          <p>
            {m.syncLastAt(new Date(syncStatus.last_sync_at).toLocaleString())}
            {syncStatus.last_summary
              ? ` · ${m.syncSummary(
                  syncStatus.last_summary.uploaded,
                  syncStatus.last_summary.downloaded,
                  syncStatus.last_summary.conflicts,
                )}`
              : ''}
          </p>
        ) : null}
        {syncStatus?.last_summary?.fresh_start ? <p>{m.syncFreshStart}</p> : null}
        {syncStatus?.last_summary?.name_clashes && syncStatus.last_summary.name_clashes.length > 0 ? (
          <p role="status">{m.syncNameClashes(syncStatus.last_summary.name_clashes.join(', '))}</p>
        ) : null}
        {syncStatus?.last_summary && (syncStatus.last_summary.failed ?? 0) > 0 ? (
          <p role="status" data-testid="sync-failed-files">
            {m.syncFailedFiles(syncStatus.last_summary.failed ?? 0, (syncStatus.last_summary.failed_paths ?? []).join(', '))}
          </p>
        ) : null}
        {syncError ? <p role="alert">{syncError}</p> : null}
      </section>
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
        <p>{m.mobileVersion(__APP_VERSION__)}</p>
        <button type="button" className="mtl-mobile__btn mtl-mobile__btn--wide" onClick={() => void copyDiag()} data-testid="diag-copy">
          {diag === 'busy' ? m.diagCopying : m.diagCopy}
        </button>
        {diag === 'copied' ? <p>{m.diagCopied}</p> : null}
        {diag === 'failed' ? <p>{m.diagCopyFailed}</p> : null}
      </section>
    </div>
  );
}
