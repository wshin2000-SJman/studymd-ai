import React, { useCallback, useEffect, useState } from 'react';
import { Cloud, RefreshCw, Unlink } from 'lucide-react';
import {
  disconnectGoogleDrive,
  getSyncStatus,
  startGoogleDriveOAuth,
  triggerSyncNow,
  type SyncStatus,
} from '../api/client';
import { useT } from '../i18n/useT';

interface GoogleDriveSyncSectionProps {
  /** Called after a sync modifies local files (downloads, conflicts, local trash). */
  onSynced?: () => void;
}

/** Google Drive sync controls inside Desktop Settings (applied immediately, not on Save). */
export const GoogleDriveSyncSection: React.FC<GoogleDriveSyncSectionProps> = ({ onSynced }) => {
  const tr = useT();
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [waitingOAuth, setWaitingOAuth] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await getSyncStatus();
      setStatus(s);
      if (s.connected && !s.reconnect_needed) setWaitingOAuth(false);
      // "Connect again" has its own notice below.
      setError(s.reconnect_needed ? null : s.last_error);
    } catch (err) {
      setError((err as Error).message || String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleConnect = async () => {
    setBusy(true);
    setError(null);
    try {
      const { auth_url } = await startGoogleDriveOAuth();
      window.open(auth_url, '_blank', 'noopener,noreferrer');
      setWaitingOAuth(true);
    } catch (err) {
      setError((err as Error).message || String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSyncNow = async () => {
    setBusy(true);
    setError(null);
    try {
      const { summary } = await triggerSyncNow();
      await load();
      if (summary.downloaded > 0 || summary.conflicts > 0 || summary.trashed_local > 0) {
        onSynced?.();
      }
    } catch (err) {
      setError((err as Error).message || String(err));
      await load();
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      await disconnectGoogleDrive();
      setWaitingOAuth(false);
      await load();
    } catch (err) {
      setError((err as Error).message || String(err));
    } finally {
      setBusy(false);
    }
  };

  const lastFormatted = status?.last_sync_at
    ? new Date(status.last_sync_at).toLocaleString()
    : null;

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
      <div className="mb-1 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-slate-200">
          <Cloud className="h-3.5 w-3.5 text-indigo-400" />
          <span>{tr.syncTitle}</span>
        </div>
        {status?.connected && (
          <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
            {tr.syncConnectedAs(status.account_email)}
          </span>
        )}
      </div>
      <p className="mb-2.5 text-[11px] leading-relaxed text-slate-400">{tr.syncSubtitle}</p>

      {status && !status.configured && (
        <p className="mb-2 rounded-sm border border-amber-500/30 bg-amber-950/30 px-2.5 py-1.5 text-[11px] text-amber-300">
          {tr.syncNotConfigured}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {!status?.connected ? (
          <>
            <button
              type="button"
              disabled={busy || !status?.configured}
              onClick={handleConnect}
              className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              <Cloud className="h-3.5 w-3.5" />
              {tr.syncConnect}
            </button>
            {waitingOAuth && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void load()}
                className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1.5 text-[11px] text-slate-200 hover:bg-slate-800"
              >
                <RefreshCw className="h-3 w-3" />
                {tr.syncRefreshStatus}
              </button>
            )}
          </>
        ) : (
          <>
            {status.reconnect_needed && (
              <button
                type="button"
                disabled={busy}
                onClick={handleConnect}
                className="inline-flex items-center gap-1.5 rounded-md bg-amber-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
                data-testid="sync-reconnect"
              >
                <Cloud className="h-3.5 w-3.5" />
                {tr.syncReconnect}
              </button>
            )}
            {waitingOAuth && status.reconnect_needed && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void load()}
                className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1.5 text-[11px] text-slate-200 hover:bg-slate-800"
              >
                <RefreshCw className="h-3 w-3" />
                {tr.syncRefreshStatus}
              </button>
            )}
            <button
              type="button"
              disabled={busy || status.syncing || status.reconnect_needed}
              onClick={handleSyncNow}
              className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${busy || status.syncing ? 'animate-spin' : ''}`} />
              {busy || status.syncing ? tr.syncSyncing : tr.syncNow}
            </button>
            <button
              type="button"
              disabled={busy || status.syncing}
              onClick={handleDisconnect}
              className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1.5 text-[11px] text-slate-300 hover:bg-slate-800 hover:text-rose-300 disabled:opacity-50"
            >
              <Unlink className="h-3 w-3" />
              {tr.syncDisconnect}
            </button>
          </>
        )}
      </div>

      {status?.reconnect_needed && (
        <p className="mt-2 rounded-sm border border-amber-500/30 bg-amber-950/30 px-2.5 py-1.5 text-[11px] text-amber-200" role="alert">
          {tr.syncReconnectNeeded}
        </p>
      )}

      {waitingOAuth && (!status?.connected || status.reconnect_needed) && (
        <p className="mt-2 text-[11px] text-indigo-300">{tr.syncConnecting}</p>
      )}

      {lastFormatted && (
        <p className="mt-2 text-[11px] text-slate-400">
          {tr.syncLastAt(lastFormatted)}
          {status?.last_summary
            ? ` · ${tr.syncSummary(
                status.last_summary.uploaded,
                status.last_summary.downloaded,
                status.last_summary.conflicts,
              )}`
            : ''}
        </p>
      )}

      {status?.last_summary?.fresh_start && (
        <p className="mt-2 text-[11px] text-slate-400">{tr.syncFreshStart}</p>
      )}

      {status?.last_summary?.name_clashes && status.last_summary.name_clashes.length > 0 && (
        <p className="mt-2 rounded-sm border border-amber-500/30 bg-amber-950/30 px-2.5 py-1.5 text-[11px] text-amber-200">
          {tr.syncNameClashes(status.last_summary.name_clashes.join(', '))}
        </p>
      )}

      {status?.last_summary && (status.last_summary.failed ?? 0) > 0 && (
        <p className="mt-2 rounded-sm border border-amber-500/30 bg-amber-950/30 px-2.5 py-1.5 text-[11px] text-amber-200" data-testid="sync-failed-files">
          {tr.syncFailedFiles(status.last_summary.failed ?? 0, (status.last_summary.failed_paths ?? []).join(', '))}
        </p>
      )}

      {error && (
        <p className="mt-2 rounded-sm border border-rose-500/30 bg-rose-950/30 px-2.5 py-1.5 text-[11px] text-rose-300">
          {error}
        </p>
      )}
    </div>
  );
};
