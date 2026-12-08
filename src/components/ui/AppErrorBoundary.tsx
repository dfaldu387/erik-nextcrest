import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

// Catches a render error anywhere in the app. Without it, one bad row unmounts the whole page and leaves a blank screen.
export class AppErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[render error]', error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div role="alert" className="mx-auto mt-24 max-w-lg space-y-4 rounded-xl border border-red-300 bg-red-50 p-6 text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100">
        <h1 className="text-lg font-semibold">Something went wrong on this page</h1>
        <p className="text-sm">{error.message || 'An unexpected error stopped the page from displaying.'}</p>
        <p className="text-xs opacity-80">The details are in the browser console (press F12). Reload the page to try again.</p>
        <button type="button" className="btn-secondary" onClick={() => window.location.reload()}>
          Reload page
        </button>
      </div>
    );
  }
}
