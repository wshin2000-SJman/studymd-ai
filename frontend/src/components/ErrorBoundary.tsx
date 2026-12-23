import React, { useEffect, useState } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { t } from '../i18n/index.ts';
import { reportClientError } from '../utils/clientLog.ts';

interface ErrorBoundaryProps {
  children: React.ReactNode;
  /** Which part of the screen this is, for the app log (`sidebar`, `workspace`, …). */
  name?: string;
  title?: string;
  description?: string;
  resetKey?: string | number | null;
  /** Custom fallback; call reset() to try rendering the children again. */
  fallback?: (reset: () => void, error: Error) => React.ReactNode;
  onError?: (error: Error) => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  error: Error | null;
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, errorMessage: '', error: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || t().unknownRenderError,
      error,
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[ErrorBoundary]', error, info.componentStack);
    // To the app log (data/logs/app.log), so a crash on the user's PC can be looked into.
    reportClientError(error, `screen part "${this.props.name ?? 'app'}" crashed`);
    this.props.onError?.(error);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, errorMessage: '', error: null });
    }
  }

  handleReset = (): void => {
    this.setState({ hasError: false, errorMessage: '', error: null });
  };

  render(): React.ReactNode {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback(this.handleReset, this.state.error ?? new Error(this.state.errorMessage));
      }
      return (
        <div className="flex h-full w-full flex-col items-center justify-center p-6 text-center">
          <div className="max-w-md rounded-xl border border-rose-500/30 bg-rose-950/20 p-5 shadow-lg">
            <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-rose-500/15 text-rose-400">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <h3 className="text-sm font-semibold text-slate-100">
              {this.props.title || t().renderErrorTitle}
            </h3>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
              {this.props.description ||
                t().renderErrorDesc}
            </p>
            {this.state.errorMessage && (
              <pre className="mt-3 max-h-24 overflow-auto rounded-lg border border-slate-800 bg-slate-950/80 p-2 text-left font-mono text-[11px] text-rose-300">
                {this.state.errorMessage}
              </pre>
            )}
            <button
              type="button"
              onClick={this.handleReset}
              className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {t().retry}
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

/**
 * Small inline fallback for one panel; the rest of the app stays usable. `note` is an extra line
 * (the editor says the text being written is kept: it lives in App, and the draft journal keeps
 * running while the panel is down).
 */
export function panelFallback(reset: () => void, _error?: Error, note?: string): React.ReactNode {
  return (
    <div
      data-testid="panel-error"
      role="alert"
      className="flex h-full w-full flex-col items-center justify-center gap-2 p-4 text-center"
    >
      <p className="text-xs text-slate-300">{t().panelFailed}</p>
      {note && <p className="text-xs text-slate-400">{note}</p>}
      <button
        type="button"
        data-testid="panel-retry"
        onClick={reset}
        className="rounded-lg bg-indigo-600 px-3 py-1 text-xs font-medium text-white transition hover:bg-indigo-500"
      >
        {t().retry}
      </button>
    </div>
  );
}

/**
 * Browser-check hook: `window.dispatchEvent(new CustomEvent('mtl-test-crash', { detail: 'sidebar' }))`
 * makes that panel throw while rendering. Only in builds made with MTL_TEST_HOOKS=1 (the
 * e2e/diagnosis check); in normal builds `__MTL_TEST_HOOKS__` is false and this is removed.
 */
export function TestCrash({ panel }: { panel: string }): React.ReactNode {
  if (!__MTL_TEST_HOOKS__) return null;
  return <TestCrashArmed panel={panel} />;
}

function TestCrashArmed({ panel }: { panel: string }): React.ReactNode {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent).detail === panel) setArmed(true);
    };
    window.addEventListener('mtl-test-crash', on);
    return () => window.removeEventListener('mtl-test-crash', on);
  }, [panel]);
  if (armed) throw new Error(`test crash in the ${panel} panel`);
  return null;
}
