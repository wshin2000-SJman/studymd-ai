import { defineConfig } from 'vite';

// Library build: one ES module at web/index.js (loaded by the app with import()).
export default defineConfig({
  build: {
    outDir: 'web',
    emptyOutDir: true,
    lib: { entry: 'src/index.ts', formats: ['es'], fileName: () => 'index.js' },
    minify: true,
  },
});
