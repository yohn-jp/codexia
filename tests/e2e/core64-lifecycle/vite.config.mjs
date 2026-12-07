import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixtureRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
// The host renders real app modules whose theme is authored with vanilla-extract, so the fixture needs the app's build plugin.
const { vanillaExtractPlugin } = createRequire(resolve(fixtureRoot, 'app/package.json'))('@vanilla-extract/vite-plugin');
const hostSource = resolve(fixtureRoot, 'app/src/contributions/ContributionHost.tsx');
const loaderFixture = resolve(fixtureRoot, 'tests/e2e/core64-lifecycle/browser-loaders.fixture.ts');

export default {
  root: fixtureRoot,
  cacheDir: join(tmpdir(), 'codexia-core64-lifecycle-vite-cache'),
  optimizeDeps: { entries: [resolve(fixtureRoot, 'tests/e2e/core64-lifecycle/host-fixture.html')] },
  esbuild: { jsx: 'automatic', jsxImportSource: 'react' },
  server: { host: '127.0.0.1', port: 4189, strictPort: true },
  resolve: {
    alias: [
      { find: '../generated/browser-modules', replacement: loaderFixture },
      { find: /^react-dom(?=\/|$)/, replacement: resolve(fixtureRoot, 'app/node_modules/react-dom') },
      { find: /^react(?=\/|$)/, replacement: resolve(fixtureRoot, 'app/node_modules/react') },
    ],
  },
  plugins: [
    vanillaExtractPlugin(),
    {
      name: 'core64-lifecycle-held-request-fixture',
      enforce: 'pre',
      resolveId(source, importer) {
        if (source === '../generated/browser-modules' && importer?.split('?')[0] === hostSource) return loaderFixture;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((request, _response, next) => {
          if (request.url?.startsWith('/api/lifecycle-held')) return;
          next();
        });
      },
    },
  ],
};
