/**
 * Text to read aloud: Markdown marks removed (bold, code ticks, heading/list/quote markers, links).
 * The note keeps the raw answer; only what is spoken goes through this.
 */
export function stripForSpeech(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/^[ \t]*(?:#{1,6}|[-*>]|\d{1,3}[.)])(?:[ \t]+|$)/gm, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}
