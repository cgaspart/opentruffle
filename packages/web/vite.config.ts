import { deflateSync } from 'node:zlib';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defaultClientConditions, defineConfig, type Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import { FAVICON_SVG, ICON_FILES, renderIcon } from './src/lib/pwa-icons.ts';

/** Emits the generated PNG icons and favicon (dev server and build). */
function pwaIcons(): Plugin {
  const files = new Map<string, { body: Uint8Array; type: string }>();
  const deflate = (d: Uint8Array) => new Uint8Array(deflateSync(d, { level: 9 }));
  const load = () => {
    if (files.size > 0) return files;
    for (const f of ICON_FILES) files.set(`/${f.fileName}`, { body: renderIcon(f, deflate), type: 'image/png' });
    files.set('/favicon.svg', { body: new TextEncoder().encode(FAVICON_SVG), type: 'image/svg+xml' });
    return files;
  };
  return {
    name: 'opentruffle:pwa-icons',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const f = load().get((req.url ?? '').split('?')[0] ?? '');
        if (!f) return next();
        res.setHeader('content-type', f.type);
        res.end(Buffer.from(f.body));
      });
    },
    generateBundle() {
      for (const [path, f] of load()) this.emitFile({ type: 'asset', fileName: path.slice(1), source: f.body });
    },
  };
}

const apiTarget = process.env.OT_API_URL ?? 'http://127.0.0.1:7300';

export default defineConfig({
  resolve: {
    // Workspace packages resolve to their TypeScript sources (no prebuild needed).
    conditions: ['@opentruffle/source', ...defaultClientConditions],
  },
  plugins: [
    react(),
    tailwindcss(),
    pwaIcons(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      injectRegister: false,
      registerType: 'prompt',
      manifestFilename: 'manifest.webmanifest',
      includeAssets: [],
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,woff2,png,svg}'],
        // Latin subsets cover the UI copy; other scripts load on demand.
        globIgnores: ['**/*-vietnamese-*.woff2'],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        rollupFormat: 'iife',
        buildPlugins: { vite: [] },
      },
      manifest: {
        id: '/',
        name: 'opentruffle',
        short_name: 'opentruffle',
        description: 'Your private, always-on AI that learns while you sleep.',
        start_url: '/?source=pwa',
        scope: '/',
        display: 'standalone',
        display_override: ['window-controls-overlay', 'standalone'],
        orientation: 'any',
        background_color: '#ecebf5',
        theme_color: '#ecebf5',
        categories: ['productivity', 'utilities'],
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          { src: '/icons/badge-96.png', sizes: '96x96', type: 'image/png', purpose: 'monochrome' },
        ],
        shortcuts: [
          {
            name: 'Ask',
            short_name: 'Ask',
            url: '/convo?source=shortcut',
            icons: [{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
          },
          {
            name: 'New memory',
            short_name: 'Memory',
            url: '/settings/memory?new=1',
            icons: [{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
          },
        ],
      },
      devOptions: { enabled: false },
    }),
  ],
  build: {
    outDir: 'dist/app',
    emptyOutDir: true,
    target: ['es2022', 'safari16'],
    sourcemap: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: apiTarget, changeOrigin: false, ws: true },
      '/v1': { target: apiTarget, changeOrigin: false },
    },
  },
  preview: {
    port: 4173,
    proxy: {
      '/api': { target: apiTarget, changeOrigin: false, ws: true },
    },
  },
});
