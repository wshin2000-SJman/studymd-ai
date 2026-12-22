// Adds or replaces one plugin in plugins-index.json (the list the app reads).
// CLI: node scripts/plugins/update-index.mjs <index.json> <entry.json>
// The index file is rewritten in place; a missing file starts from {"plugins":[]}.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Same id is replaced, others kept, sorted by id. */
export function upsertIndex(index, entry) {
  const others = (Array.isArray(index?.plugins) ? index.plugins : []).filter((p) => p.id !== entry.id);
  return { plugins: [...others, entry].sort((a, b) => a.id.localeCompare(b.id)) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [indexPath, entryPath] = process.argv.slice(2);
  if (!indexPath || !entryPath) {
    console.error('usage: update-index.mjs <index.json> <entry.json>');
    process.exit(2);
  }
  const index = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, 'utf8')) : { plugins: [] };
  const entry = JSON.parse(readFileSync(entryPath, 'utf8'));
  writeFileSync(indexPath, JSON.stringify(upsertIndex(index, entry), null, 2) + '\n');
}
