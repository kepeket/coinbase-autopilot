import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { resolve } from 'node:path'

// Separate mobile PWA build (served by the Electron companion server, no Electron APIs).
export default defineConfig({
  root: resolve('src/mobile'),
  base: '/',
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@shared': resolve('src/shared') }
  },
  build: {
    outDir: resolve('out/mobile'),
    emptyOutDir: true,
    target: 'es2022'
  },
  server: { port: 5174, host: '127.0.0.1' }
})
