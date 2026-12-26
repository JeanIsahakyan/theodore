import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { port: 4180, host: true },
  preview: { port: 4180 },
  build: { outDir: 'dist', emptyOutDir: true },
});
