import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App.tsx';
import { AppErrorBoundary } from './components/ui/AppErrorBoundary';
import { installGlobalErrorHandler } from './lib/globalErrors';
import { applyTheme, getStoredTheme } from './lib/theme';

applyTheme(getStoredTheme());
installGlobalErrorHandler();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </StrictMode>,
);
