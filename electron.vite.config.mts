import { createReadStream } from 'node:fs';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';
import type { Plugin } from 'vite';
import { SYSTEM_FONTS } from './src/shared/system-fonts';

// The strict policy lives in src/renderer/index.html. Vite's dev server needs inline scripts and
// styles for hot reload and a websocket back to itself; production never gets these.
function devCsp(): Plugin {
  return {
    name: 'locret-dev-csp',
    apply: 'serve',
    transformIndexHtml(html) {
      return html
        .replace("script-src 'self'", "script-src 'self' 'unsafe-inline'")
        .replace("style-src 'self'", "style-src 'self' 'unsafe-inline'")
        .replace("connect-src 'self'", "connect-src 'self' ws://localhost:*");
    },
  };
}

// What main's app:// handler does for the macOS appearance's serif, for pages from the dev server.
function devSystemFonts(): Plugin {
  return {
    name: 'locret-dev-system-fonts',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const file = SYSTEM_FONTS.get(request.url ?? '');
        if (!file) return next();
        response.setHeader('Content-Type', 'font/ttf');
        createReadStream(file).on('error', next).pipe(response);
      });
    },
  };
}

export default defineConfig({
  main: {},
  preload: {},
  renderer: {
    plugins: [react(), tailwindcss(), devCsp(), devSystemFonts()],
    build: {
      // Inlined assets would need data: in the CSP.
      assetsInlineLimit: 0,
    },
  },
});
