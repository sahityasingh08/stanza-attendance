// Puts the pages and the models into the folder dist, which Vercel serves. The names are the same as in server.js.
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url)), dist = join(root, 'dist'), faceApi = join(root, 'node_modules/@vladmandic/face-api');
const put = (from, to) => cpSync(from, join(dist, to), { recursive: true });
rmSync(dist, { recursive: true, force: true }); mkdirSync(dist);

put(join(root, 'public'), '');
put(join(root, 'models'), 'real-models');
put(join(faceApi, 'dist/face-api.js'), 'vendor/face-api.js');
for (const name of ['ssd_mobilenetv1_model', 'face_landmark_68_model', 'face_recognition_model']) for (const end of ['.bin', '-weights_manifest.json']) put(join(faceApi, 'model', name + end), `models/${name}${end}`);
// The upload to Vercel leaves these out, because they are in the package onnxruntime-web as well.
const own = join(root, 'vendor/onnxruntime'), from = existsSync(own) ? own : join(root, 'node_modules/onnxruntime-web/dist');
for (const name of ['ort.wasm.min.js', 'ort.webgpu.min.js', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm', 'ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm']) put(join(from, name), `vendor/onnxruntime/${name}`);
