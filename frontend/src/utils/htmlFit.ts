/** Fitting a desktop-width HTML page onto a phone screen. */

/** Width the page is laid out at when it declares no viewport (it was made for a computer). */
export const PROBE_WIDTH = 1024;

/** Scale that makes `contentWidth` fit `viewWidth`; never enlarges, 1 when a width is unknown. */
export function fitScale(contentWidth: number, viewWidth: number): number {
  if (!(contentWidth > 0) || !(viewWidth > 0)) return 1;
  return Math.min(1, viewWidth / contentWidth);
}

/**
 * Whether the page has `<meta name="viewport">` in its head (a page made for phones).
 * Only the part before `<body` is looked at.
 */
export function declaresViewport(html: string): boolean {
  const lower = html.slice(0, 65536).toLowerCase();
  const body = lower.search(/<body[\s>]/);
  const head = body < 0 ? lower : lower.slice(0, body);
  const metas = head.match(/<meta\b[^>]*>/g) ?? [];
  return metas.some((m) => /\bname\s*=\s*["']?viewport["'\s>/]/.test(m));
}
