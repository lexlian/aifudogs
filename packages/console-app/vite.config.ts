// SPDX-License-Identifier: Apache-2.0
/**
 * The console build (D22, D49, D-C10-6).
 *
 * Vite's default `outDir` is `dist` inside the project root: the build belongs
 * to this package. The control plane serves it at `/console`; the release
 * assembly (`build:standalone`) is what copies it into the deploy tree. `base`
 * is absolute because the control plane mounts the app under a prefix and
 * every asset URL must resolve there.
 */

import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  base: '/console/',
  plugins: [react()],
  resolve: {
    // Vite string aliases are prefix matches, so the subpath must come first.
    alias: [
      {
        find: '@aifudogs/gateway-i18n/sync',
        replacement: fileURLToPath(new URL('../i18n/src/sync.ts', import.meta.url)),
      },
    ],
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
  server: {
    port: 5173,
    proxy: {
      // The dev server proxies the admin API to a running control plane, so
      // the SPA uses the same same-origin cookie flow as production.
      '/admin': 'http://127.0.0.1:9080',
    },
  },
})
