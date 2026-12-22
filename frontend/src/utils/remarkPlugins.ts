import type { Pluggable, PluggableList } from 'unified';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import remarkMath from 'remark-math';
import remarkHighlight from './remarkHighlight.ts';
import remarkDropSpot from './remarkDropSpot.ts';

// Disable single-tilde strikethrough so Korean number ranges like "5~10분 ... 20~30분" never turn into <del>.
export const REMARK_PLUGINS: PluggableList = [
  [remarkGfm, { singleTilde: false }],
  remarkBreaks,
  remarkMath,
  remarkHighlight,
  remarkDropSpot,
];

let withWiki: { plugin: Pluggable; list: PluggableList } | null = null;

/**
 * The preview's remark plugins: `REMARK_PLUGINS`, or the same list plus the wikilink plugin.
 * Always one of two fixed arrays, so RichMarkdown's memo never sees a new list per render.
 */
export function remarkPluginsFor(wiki: Pluggable | null): PluggableList {
  if (wiki === null) return REMARK_PLUGINS;
  if (withWiki?.plugin !== wiki) withWiki = { plugin: wiki, list: [...REMARK_PLUGINS, wiki] };
  return withWiki.list;
}
