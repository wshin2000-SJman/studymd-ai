// Copies the runtime assets the VAD needs next to web/index.js.
// Only the single-thread ORT wasm/mjs and the production worklet; never *.dev.js or jsep/asyncify/jspi wasm.
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'web');
const vad = join(root, 'node_modules/@ricky0123/vad-web/dist');
const ort = join(root, 'node_modules/onnxruntime-web/dist');
const files = [
  [vad, 'vad.worklet.bundle.min.js'],
  [vad, 'silero_vad_v5.onnx'],
  [ort, 'ort-wasm-simd-threaded.wasm'],
  [ort, 'ort-wasm-simd-threaded.mjs'],
];
mkdirSync(out, { recursive: true });
for (const [dir, name] of files) {
  const src = join(dir, name);
  if (!existsSync(src)) throw new Error(`missing asset: ${src}`);
  copyFileSync(src, join(out, name));
}
