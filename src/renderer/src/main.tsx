import '@fontsource-variable/inter';
import '@fontsource-variable/source-serif-4/opsz.css';
import '@fontsource-variable/source-serif-4/opsz-italic.css';
import './styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';

async function start() {
  // Spelled out as import.meta.env.DEV so the bundler drops the mock, and its seed, from production.
  if (import.meta.env.DEV) {
    const params = new URLSearchParams(location.search);
    if (params.has('mock') || import.meta.env.VITE_LOCRET_MOCK === '1') {
      const { installMock } = await import('./dev/mock');
      await installMock(params);
    }
  }

  const root = document.getElementById('root');
  if (!root) throw new Error('Missing #root');
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void start();
