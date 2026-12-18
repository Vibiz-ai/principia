import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/** Static build for principiad to serve at `/` (same origin as /v1/cmd and /v1/stream). */
export default defineConfig({
  plugins: [react()],
  base: '/',
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false },
  server: {
    // `pnpm dev` against a principiad running locally; stop it when done.
    proxy: { '/v1': { target: 'http://127.0.0.1:7433', ws: true } },
  },
})
