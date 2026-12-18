import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// Two pages: the app, and the page a share link opens (kept apart, so listeners don't load the whole app).
export default defineConfig({
  build: { rollupOptions: { input: { main: resolve(import.meta.dirname, 'index.html'), listen: resolve(import.meta.dirname, 'listen.html') } } }
});
