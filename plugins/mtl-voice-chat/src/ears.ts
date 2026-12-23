// The microphone and voice-activity detection (Silero VAD v5 on onnxruntime-web, single thread).
// Straight from real-time-vad: the package index also pulls in the full onnxruntime-web
// (WebGPU/JSEP) through non-real-time-vad; this file only uses onnxruntime-web/wasm.
import { MicVAD } from '@ricky0123/vad-web/dist/real-time-vad.js';
import { str } from './i18n.ts';
import type { Lang } from './i18n.ts';
import type { Ears } from './session.ts';
import { StartError, startErrorKind } from './voiceUi.ts';

/** web/ — the worklet, the model and the ORT wasm sit next to index.js. */
// (Through a variable: Vite rewrites a literal `new URL('…', import.meta.url)` into a bundled asset.)
const HERE = import.meta.url;
const ASSET_BASE = new URL('./', HERE).href;

const MIC: MediaTrackConstraints = {
  channelCount: 1,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

function browserCanRun(): boolean {
  return (
    typeof WebAssembly === 'object' &&
    typeof AudioContext === 'function' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function'
  );
}

/**
 * Frees a MicVAD whose start() failed. Its destroy() throws before releasing the model when the
 * audio nodes were never made, so the ONNX session is released directly (private field in 0.0.31).
 */
function releaseFailed(vad: MicVAD): void {
  vad.destroy().catch(() => {
    const model = (vad as unknown as { model?: { release?: () => Promise<void> } }).model;
    void model?.release?.().catch(() => {});
  });
}

/**
 * Real ears. `ctx` must be created (and resumed) inside the click that starts the chat,
 * so Safari lets it run; the ears close it when they stop.
 */
export class MicEars implements Ears {
  /** Why the last start failed (null if it did not). */
  error: StartError | null = null;
  private vad: MicVAD | null = null;
  private stopped = false;
  private ctx: AudioContext;
  private lang: Lang;

  constructor(ctx: AudioContext, lang: Lang) {
    this.ctx = ctx;
    this.lang = lang;
  }

  async start(h: { onSpeechStart(): void; onSpeechEnd(samples: Float32Array): void }): Promise<void> {
    if (!browserCanRun()) {
      this.closeCtx();
      throw this.fail('unsupported');
    }
    let vad: MicVAD | null = null;
    let stream: MediaStream | null = null;
    const open = async () => (stream = await navigator.mediaDevices.getUserMedia({ audio: MIC }));
    try {
      // Load first, start second, so a failed start still has an instance to release.
      vad = await MicVAD.new({
        model: 'v5',
        baseAssetPath: ASSET_BASE,
        onnxWASMBasePath: ASSET_BASE,
        audioContext: this.ctx,
        ortConfig: (ort) => {
          ort.env.wasm.numThreads = 1; // no worker threads: worker-src stays as it is
          ort.env.wasm.proxy = false;
          ort.env.logLevel = 'error';
        },
        getStream: open,
        resumeStream: open,
        // The session only accepts an end after an accepted start: the "real" start fires once
        // the minimum speech length is reached, so a short noise never cuts the AI off.
        onSpeechRealStart: () => {
          if (!this.stopped) h.onSpeechStart();
        },
        onSpeechEnd: (audio) => {
          if (!this.stopped) h.onSpeechEnd(audio);
        },
        onSpeechStart: () => {},
        onVADMisfire: () => {},
        startOnLoad: false,
      });
      await vad.start();
    } catch (e) {
      // MicVAD does not release a stream it opened before failing: turn the microphone off.
      (stream as MediaStream | null)?.getTracks().forEach((t) => t.stop());
      if (vad) releaseFailed(vad);
      this.closeCtx(); // a failed start is final: the session never calls stop() for it
      if (this.stopped) throw e; // ended while starting: not a browser or permission problem
      throw this.fail(startErrorKind(e), e);
    }
    this.vad = vad;
    if (this.stopped) this.release();
  }

  stop(): void {
    this.stopped = true;
    this.release();
  }

  private release(): void {
    const vad = this.vad;
    this.vad = null;
    if (vad) void vad.destroy().catch(() => {}).finally(() => this.closeCtx());
    else if (this.stopped) this.closeCtx();
  }

  private closeCtx(): void {
    if (this.ctx.state !== 'closed') void this.ctx.close().catch(() => {});
  }

  private fail(kind: 'micDenied' | 'micMissing' | 'unsupported', cause?: unknown): StartError {
    if (cause) console.warn('voice chat: listening did not start', cause);
    this.error = new StartError(kind, str(this.lang, kind));
    return this.error;
  }
}
