import Swal from 'sweetalert2';

// Shows uncaught errors and unhandled promise rejections in a dialog, so a failure outside React rendering (for example
// in a file import handler) does not leave the screen blank with no explanation. Each message is shown once per 10 seconds.
const SHOW_AGAIN_MS = 10_000;
const lastShown = new Map<string, number>();

function describe(value: unknown): string {
  if (value instanceof Error) return value.message || value.name;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function showUnexpectedError(value: unknown, source: string) {
  const message = describe(value) || 'An unexpected error happened.';
  console.error(`[${source}]`, value);

  const now = Date.now();
  if (now - (lastShown.get(message) ?? 0) < SHOW_AGAIN_MS) return;
  lastShown.set(message, now);

  void Swal.fire({
    icon: 'error',
    title: 'Something went wrong',
    text: message,
    footer: 'Details are in the browser console (F12). If the page stops responding, reload it.',
    confirmButtonText: 'OK',
    confirmButtonColor: '#7c3aed',
  });
}

// Ignored: browser notices that are not failures and that no user action can fix.
const IGNORED = [/ResizeObserver loop/i];

export function installGlobalErrorHandler() {
  window.addEventListener('error', (event) => {
    if (IGNORED.some((pattern) => pattern.test(event.message))) return;
    showUnexpectedError(event.error ?? event.message, 'uncaught error');
  });
  window.addEventListener('unhandledrejection', (event) => {
    showUnexpectedError(event.reason, 'unhandled promise rejection');
  });
}
