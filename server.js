// The app on this computer. It answers only on this computer, and keeps everything in the folder data.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, extname, normalize, sep } from 'node:path';
import { openStore, UserError } from './db.js';
import { openApp, serve } from './app.js';
import { openTablets } from './tablet.js';
import { openCable } from './cable.js';
import { openMail } from './mail.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const port = Number(process.env.PORT || 4600);
const store = openStore(join(root, process.env.DB_FILE || 'data/attendance.db')), apk = join(root, 'tablet', 'stanza-tablet.apk');
const tablets = openTablets(store, Number(process.env.TABLET_PORT || 4601)), cable = openCable({ root, apk, tablets }), mail = openMail(store, tablets);
const app = openApp({ store, tablets, mail, cable, apk });

const faceApi = join(root, 'node_modules', '@vladmandic', 'face-api');
const pub = join(root, 'public');
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.bin': 'application/octet-stream', '.mjs': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm' };

async function sendFile(res, base, rel) {
  const file = normalize(join(base, rel));
  if (!file.startsWith(base + sep)) throw new UserError('Not found.', 404);
  let data;
  try { data = await readFile(file); } catch { throw new UserError('Not found.', 404); }
  res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream', 'Cache-Control': base === pub ? 'no-cache' : 'max-age=86400' });
  res.end(data);
}

async function handle(req, res) {
  // Only answer to this computer's own names, so other websites cannot reach the API.
  const host = req.headers.host ?? '';
  if (host !== `localhost:${port}` && host !== `127.0.0.1:${port}`) throw new UserError('Open this app at localhost.', 403);
  if (req.headers.origin && req.headers.origin !== `http://${host}`) throw new UserError('Request blocked.', 403);

  const path = decodeURIComponent(new URL(req.url, `http://${host}`).pathname);
  if (path.startsWith('/api/')) return app.handle(req, res);
  if (req.method !== 'GET') throw new UserError('Not found.', 404);
  if (path === '/') return sendFile(res, pub, 'index.html');
  if (path === '/register') return sendFile(res, pub, 'register.html');
  if (path === '/admin') return sendFile(res, pub, 'admin.html');
  if (path === '/vendor/face-api.js') return sendFile(res, faceApi, 'dist/face-api.js');
  if (path.startsWith('/vendor/onnxruntime/')) return sendFile(res, join(root, 'vendor', 'onnxruntime'), path.slice(20));
  if (path.startsWith('/real-models/')) return sendFile(res, join(root, 'models'), path.slice(13));
  if (path.startsWith('/models/')) return sendFile(res, join(faceApi, 'model'), path.slice(8));
  return sendFile(res, pub, path.slice(1));
}

http.createServer(serve(handle)).listen(port, '127.0.0.1', () => console.log(`Attendance is running at http://localhost:${port}`));
