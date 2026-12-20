import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          'react-vendor': ['react', 'react-dom'],
          'editor-vendor': [
            '@codemirror/state',
            '@codemirror/view',
            '@codemirror/commands',
            '@codemirror/language',
            '@codemirror/lang-markdown',
            '@codemirror/language-data',
            '@codemirror/search',
            '@codemirror/autocomplete',
            '@lezer/highlight',
          ],
          'markdown-vendor': [
            'react-markdown',
            'remark-gfm',
            'remark-breaks',
            'remark-math',
            'rehype-raw',
            'rehype-sanitize',
            'rehype-katex',
            'rehype-highlight',
          ],
          'icons-vendor': ['lucide-react'],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
      },
    },
  },
});
