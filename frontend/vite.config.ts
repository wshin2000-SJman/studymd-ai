import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import fs from 'node:fs';
import path from 'node:path';

const pkg = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

/** A code-splitting group that takes exactly these npm packages (by their node_modules folder). */
function vendorGroup(name: string, packages: string[]) {
  const escaped = packages.map((p) => p.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'));
  return { name, test: new RegExp(`[\\\\/]node_modules[\\\\/](${escaped.join('|')})[\\\\/]`) };
}

/**
 * Modern browsers (Edge/Chrome/Firefox/Safari) all support woff2.
 * Pruning duplicate legacy .ttf and .woff KaTeX fonts saves ~1.4 MB with zero visual impact.
 */
function pruneLegacyKatexFonts() {
  return {
    name: 'prune-legacy-katex-fonts',
    closeBundle() {
      const assetsDir = path.resolve(import.meta.dirname, 'dist', 'assets');
      if (!fs.existsSync(assetsDir)) return;
      for (const file of fs.readdirSync(assetsDir)) {
        if (file.startsWith('KaTeX_') && (file.endsWith('.ttf') || file.endsWith('.woff'))) {
          fs.unlinkSync(path.join(assetsDir, file));
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), pruneLegacyKatexFonts()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    // Browser-check hooks (`TestCrash`): only when built with MTL_TEST_HOOKS=1, never in a release.
    __MTL_TEST_HOOKS__: JSON.stringify(process.env.MTL_TEST_HOOKS === '1'),
  },
  build: {
    rolldownOptions: {
      output: {
        // Vite 8 (rolldown) no longer takes the object form of `manualChunks`. Each group
        // takes the listed packages by folder; their shared helpers are split automatically.
        codeSplitting: {
          groups: [
            vendorGroup('react-vendor', ['react', 'react-dom', 'scheduler']),
            vendorGroup('editor-vendor', [
              '@codemirror/state',
              '@codemirror/view',
              '@codemirror/commands',
              '@codemirror/language',
              '@codemirror/lang-markdown',
              '@codemirror/search',
              '@codemirror/autocomplete',
              '@lezer/highlight',
            ]),
            vendorGroup('markdown-vendor', [
              'react-markdown',
              'remark-gfm',
              'remark-breaks',
              'remark-math',
              'rehype-raw',
              'rehype-sanitize',
            ]),
            // rehype-katex and rehype-highlight are left out on purpose: RichMarkdown imports them
            // only when a note has math or labeled code, so they get their own chunks.
            vendorGroup('icons-vendor', ['lucide-react']),
          ],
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
