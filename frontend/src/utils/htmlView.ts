/** Small rules for the sandboxed HTML viewer (components/HtmlViewer.tsx). */

/**
 * The iframe address for a `/view/<ticket>/<name>` path. The server's CSP `frame-ancestors`
 * allows only `http://127.0.0.1:<port>`, so on that host the address is absolute on it.
 * Anywhere else (the Vite dev server) the relative path is used as it is.
 */
export function frameSrc(rel: string, loc: { hostname: string; port: string }): string {
  if (loc.hostname !== '127.0.0.1') return rel;
  return `http://127.0.0.1:${loc.port}${rel}`;
}

/** `/view/<ticket>/` of a view path, or null when it is not one. */
export function viewPrefix(rel: string): string | null {
  const m = /^\/view\/([0-9a-f]{32})\//.exec(rel);
  return m ? m[0] : null;
}

/** True only for an address on `origin` under our ticket's `/view/<ticket>/`. */
export function isOwnViewHref(href: string | null | undefined, prefix: string, origin: string): boolean {
  if (!href) return false;
  return href.startsWith(origin + prefix);
}

/** Paths that already showed the "needs the internet" note: newest last, at most `max`. */
export function rememberShown(list: readonly string[], path: string, max = 300): string[] {
  const out = list.filter((p) => p !== path);
  out.push(path);
  return out.length > max ? out.slice(out.length - max) : out;
}

/** An HTML file (the server's own rule: `.html` or `.htm`, any case). */
export function isHtmlPath(path: string): boolean {
  return /\.html?$/i.test(path);
}

/**
 * The name to rename an HTML file to. The list shows names without the extension, and the
 * server only renames html to html, so the old extension is added back when it was left out.
 */
export function htmlRenameTarget(newName: string, oldPath: string): string {
  if (isHtmlPath(newName)) return newName;
  const ext = /\.html?$/i.exec(oldPath)?.[0] ?? '.html';
  return newName + ext;
}
