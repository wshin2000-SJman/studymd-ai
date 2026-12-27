/** The size limit of a saved note (audit L8). */

/** Same as the server's `notes::MAX_NOTE_BYTES`: a save over this gets HTTP 413. */
export const MAX_NOTE_BYTES = 5 * 1024 * 1024;

/** UTF-8 size of `text`, as the server counts it (`str::len` of the sent text). */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4; // a pair: one 4-byte letter
        i++;
      } else bytes += 3; // a lone half is sent as U+FFFD
    } else bytes += 3;
  }
  return bytes;
}

/**
 * True when the server would refuse to save `text` (over 5 MB). Cheap for the usual note:
 * only text between 1.7 MB and 5 MB letters is counted byte by byte.
 */
export function tooBigToSave(text: string): boolean {
  if (text.length > MAX_NOTE_BYTES) return true; // at least one byte per letter
  if (text.length * 3 <= MAX_NOTE_BYTES) return false; // at most three bytes per letter
  return utf8ByteLength(text) > MAX_NOTE_BYTES;
}

/**
 * Whether a failed save should be tried again by itself after a wait. A note too big for
 * the server (413) never gets saved by trying again: it waits until the text changes.
 */
export function retriesAfterSaveFailure(status: number): boolean {
  return status !== 413;
}
