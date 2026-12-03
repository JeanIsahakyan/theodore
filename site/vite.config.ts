import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const plansContract = fileURLToPath(
  new URL('../cloud/src/plans/contract.ts', import.meta.url),
);
const desktopUi = fileURLToPath(new URL('../ui/src', import.meta.url));

// The site shares the desktop's look: `@desktop/*` reaches the pure modules
// of ui/src (logo colours, tokens) without its stores or Tauri bindings.
// `@plans` is the one plan catalog (cloud/src/plans/contract.ts, pure data).
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@desktop': desktopUi, '@plans': plansContract },
  },
  server: {
    port: 4173,
    fs: { allow: ['.', desktopUi, plansContract] },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
