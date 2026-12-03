import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { PRODUCTION_CSP_META } from './src/lib/security';

function strictCspPlugin(): Plugin {
  return {
    name: 'snxwboard-strict-csp',
    apply: 'build',
    transformIndexHtml(html) {
      const meta = `    <meta http-equiv="Content-Security-Policy" content="${PRODUCTION_CSP_META}" />`;
      return html.replace('<head>', `<head>\n${meta}`);
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), strictCspPlugin()],
  server: {
    port: 5173,
    host: true,
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
