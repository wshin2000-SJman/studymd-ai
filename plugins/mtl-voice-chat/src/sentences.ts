const MAX = 300;
const MIN = 8;
const TERM = '.!?。…';

export class SentenceSplitter {
  private buf = '';
  private pending: string | null = null;

  push(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    for (;;) {
      const b = this.boundary();
      if (b > 0 && b <= MAX) {
        const piece = this.buf.slice(0, b);
        this.buf = this.buf.slice(b);
        this.emit(piece.trim(), out);
      } else if (this.buf.length > MAX) {
        const space = this.buf.lastIndexOf(' ', MAX - 1);
        const cut = space > 0 ? space + 1 : MAX;
        const piece = this.buf.slice(0, cut);
        this.buf = this.buf.slice(cut);
        this.emit(piece, out);
      } else break;
    }
    return out;
  }

  flush(): string[] {
    const out: string[] = [];
    const rest = this.buf.trim();
    this.buf = '';
    if (rest) this.emit(rest, out);
    if (this.pending !== null) {
      out.push(this.pending);
      this.pending = null;
    }
    return out;
  }

  // End index (exclusive) of the first sentence in buf, or 0 if none yet.
  private boundary(): number {
    const s = this.buf;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '\n') return i + 1;
      if (TERM.includes(c) && i + 1 < s.length && /\s/.test(s[i + 1])) return i + 1;
    }
    return 0;
  }

  private emit(chunk: string, out: string[]): void {
    if (!chunk.trim()) return;
    if (this.pending !== null) {
      const joined = `${this.pending} ${chunk}`;
      if (joined.length <= MAX) chunk = joined;
      else out.push(this.pending);
      this.pending = null;
    }
    if (chunk.length < MIN) this.pending = chunk;
    else out.push(chunk);
  }
}
