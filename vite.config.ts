import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The app lives in web/ and builds to dist/ (served at the root of bnb.notes.markets).
export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: { outDir: '../dist', emptyOutDir: true, target: 'es2022' },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@zama-fhe/sdk'] },
  // Local runs read market data from the live site (the Worker serves these paths in production).
  server: { proxy: { '/api': { target: 'https://bnb.notes.markets', changeOrigin: true } } },
  preview: { proxy: { '/api': { target: 'https://bnb.notes.markets', changeOrigin: true } } },
});
