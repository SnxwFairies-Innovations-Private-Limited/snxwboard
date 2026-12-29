import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { PRODUCTION_CSP_META } from './src/lib/security';
import { SNXWBOX_ROBOTS, withStagingTitle } from './src/lib/snxwbox';

function strictCspPlugin(): Plugin {
  return {
    name: 'snxwboard-strict-csp',
    apply: 'build',
    transformIndexHtml(html) {
      if (html.includes('http-equiv="Content-Security-Policy"')) return html;
      const meta = `    <meta http-equiv="Content-Security-Policy" content="${PRODUCTION_CSP_META}" />`;
      return html.replace('<head>', `<head>\n${meta}`);
    },
  };
}

export function snxwboxHtmlPlugin(): Plugin {
  return {
    name: 'snxwboard-snxwbox-html',
    transformIndexHtml(html) {
      if (process.env.VITE_SNXWBOX_ENV !== 'staging') return html;
      return html
        .replace('</head>', `  <meta name="robots" content="${SNXWBOX_ROBOTS}" />\n  </head>`)
        .replace(/<title>([^<]*)<\/title>/, (_, title: string) => `<title>${withStagingTitle(title)}</title>`);
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), strictCspPlugin(), snxwboxHtmlPlugin()],
  server: {
    port: 5173,
    host: true,
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
