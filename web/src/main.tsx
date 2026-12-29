import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { safeStorageGet, THEME_STORAGE_KEY } from './lib/storage';
import { isTeamPath } from './lib/team';
import { isDevicePath } from './lib/device';
import './index.css';

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Root element #root not found in document.');
}
const root = rootElement;

async function loadPage(): Promise<ReactNode> {
  if (isDevicePath(window.location.pathname)) {
    document.documentElement.classList.toggle('dark', safeStorageGet('local', THEME_STORAGE_KEY) === 'dark');
    const { DeviceApprovePage } = await import('./components/DeviceApprovePage');
    return <DeviceApprovePage />;
  }
  if (isTeamPath(window.location.pathname)) {
    document.documentElement.classList.toggle('dark', safeStorageGet('local', THEME_STORAGE_KEY) === 'dark');
    const { TeamApp } = await import('./components/TeamApp');
    return <TeamApp />;
  }
  const { App } = await import('./App');
  return <App />;
}

loadPage()
  .then((page) => createRoot(root).render(<StrictMode>{page}</StrictMode>))
  .catch(() => {
    root.textContent = 'The page could not be loaded. Please reload it.';
  });
