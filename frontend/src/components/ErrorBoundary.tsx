import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { t } from '../i18n/index.ts';

interface ErrorBoundaryProps {
  children: React.ReactNode;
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

/** Small inline fallback for a side panel; the rest of the app stays usable. */
export function panelFallback(reset: () => void): React.ReactNode {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-4 text-center">
      <p className="text-xs text-slate-400">{t().panelFailed}</p>
      <button
        type="button"
        onClick={reset}
        className="rounded-lg bg-indigo-600 px-3 py-1 text-xs font-medium text-white transition hover:bg-indigo-500"
      >
        {t().retry}
      </button>
    </div>
  );
}
