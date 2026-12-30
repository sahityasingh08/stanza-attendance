// Everything under /api. server.js runs it on this computer, api/index.js runs it on the internet.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import './public/real.js';
import { UserError, dateOf } from './db.js';

const HOUR = 3600e3, SESSION = 8 * HOUR, ALWAYS = 400 * 24 * HOUR; // 400 days is the longest a browser keeps a cookie

// Turns a handler into what Node and Vercel call. Problems become an answer that the pages can show.
export const serve = (work) => async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  try { await work(req, res); } catch (e) {
    const known = e instanceof UserError || e instanceof URIError;
    if (!known) console.error(e);
    if (res.headersSent) return res.end();
    res.writeHead(known ? e.status ?? 400 : 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: known ? e.message : 'Something failed on the server. Check its log for details.' }));
  }
};

async function readAll(req, most) {
  const large = () => new UserError('Request is too large.', 413);
  if (Number(req.headers['content-length']) > most) throw large(); // before reading, so that the answer still arrives
  let size = 0; const parts = [];
  for await (const c of req) { if ((size += c.length) > most) throw large(); parts.push(c); }
  return Buffer.concat(parts);
}
async function readBody(req) {
  if (!/^application\/json/.test(req.headers['content-type'] ?? '')) throw new UserError('Send JSON.', 415);
  let body;
  try { body = JSON.parse((await readAll(req, 200_000)).toString() || '{}'); } catch (e) { throw e instanceof UserError ? e : new UserError('Send valid JSON.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new UserError('Send a JSON object.');
  return body;
}

// "Chrome on Windows", from what a browser says about itself.
function browserName(says = '') {
  const first = (list) => list.find(([sign]) => sign.test(says))?.[1];
  const browser = first([[/Edg/, 'Edge'], [/OPR|Opera/, 'Opera'], [/SamsungBrowser/, 'Samsung Internet'], [/Firefox|FxiOS/, 'Firefox'], [/Chrome|CriOS/, 'Chrome'], [/Safari/, 'Safari']]) ?? 'A browser';
  const system = first([[/Android/, 'Android'], [/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Windows/, 'Windows'], [/CrOS/, 'a Chromebook'], [/Mac OS/, 'a Mac'], [/Linux/, 'Linux']]);
  return system ? `${browser} on ${system}` : browser;
}

// hosted is set when the app is on the internet, where anybody can open it: { setupCode, cronSecret }. Then only devices
// that the admin has allowed take attendance. Otherwise students could do it from home, and strangers could read the names.
export function openApp({ store, tablets, mail, cable = null, apk = null, hosted = null }) {
  const { db } = store;
  db.exec(`
    -- Who may come in: the admin for some hours after the PIN, and devices for the portal. id is a hash of their cookie.
    CREATE TABLE IF NOT EXISTS visitors (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('admin','device')),
      name TEXT NOT NULL,
      made INTEGER NOT NULL,
      until INTEGER -- empty for a device, which stays until the admin removes it
    );
    -- Wrong PINs, counted for each address they come from.
    CREATE TABLE IF NOT EXISTS tries (who TEXT PRIMARY KEY, wrong INTEGER NOT NULL, until INTEGER NOT NULL);
  `);

  const digest = (text) => createHash('sha256').update(text).digest('hex');
  const cookie = (req, kind) => new RegExp(`(?:^|;\\s*)${kind}=([a-f0-9]{64})(?:;|$)`).exec(req.headers.cookie ?? '')?.[1];
  const isIn = (req, kind) => { const c = cookie(req, kind); return Boolean(c && db.prepare('SELECT 1 FROM visitors WHERE id = ? AND kind = ? AND (until IS NULL OR until > ?)').get(digest(c), kind, Date.now())); };
  const isAdmin = (req) => isIn(req, 'admin');
  const mayScan = (req) => !hosted || isIn(req, 'device') || isAdmin(req);
  const giveCookie = (res, kind, value) => res.setHeader('Set-Cookie', `${kind}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${(kind === 'admin' ? SESSION : ALWAYS) / 1000}${hosted ? '; Secure' : ''}`);
  function letIn(req, res, kind) {
    const value = randomBytes(32).toString('hex'), now = Date.now();
    db.prepare('DELETE FROM visitors WHERE until < ?').run(now);
    db.prepare('INSERT INTO visitors (id, kind, name, made, until) VALUES (?, ?, ?, ?, ?)').run(digest(value), kind, browserName(req.headers['user-agent']), now, kind === 'admin' ? now + SESSION : null);
    giveCookie(res, kind, value);
  }

  const hash = (pin, salt) => scryptSync(pin, salt, 32);
  const same = (a, b) => timingSafeEqual(Buffer.from(digest(String(a ?? '')), 'hex'), Buffer.from(digest(String(b ?? '')), 'hex'));
  // Vercel says where a request comes from. One connection owns the first half of a long (IPv6) address.
  const from = (req) => { const a = hosted ? String(req.headers['x-real-ip'] ?? 'unknown') : 'here'; return a.includes(':') ? a.split(':').slice(0, 4).join(':') : a; };
  // After five wrong PINs from one address it has to wait a minute, after the next five two minutes, and so on up to an
  // hour. The try is counted before the PIN is checked, so sending many at once does not help.
  function checkPin(req, pin) {
    if (!store.raw('admin_pin')) throw new UserError('Set up the app first.', 409);
    const who = from(req), now = Date.now();
    const counted = db.prepare(`INSERT INTO tries VALUES (?, 1, 0) ON CONFLICT(who) DO UPDATE SET wrong = wrong + 1,
      until = CASE WHEN (wrong + 1) % 5 THEN 0 ELSE ? + 60000 * MIN(60, 1 << MIN(6, (wrong + 1) / 5 - 1)) END WHERE until <= ? RETURNING wrong`).get(who, now, now);
    if (!counted) {
      const minutes = Math.ceil((db.prepare('SELECT until FROM tries WHERE who = ?').get(who).until - now) / 60e3);
      throw new UserError(`Too many wrong PINs. Wait ${minutes > 1 ? `${minutes} minutes` : 'one minute'} and try again.`, 429);
    }
    const [salt, want] = store.raw('admin_pin').split(':');
    if (!timingSafeEqual(hash(String(pin ?? ''), salt), Buffer.from(want, 'hex'))) throw new UserError('Wrong PIN.', 401);
    db.prepare('DELETE FROM tries WHERE who = ?').run(who);
  }

  // The page sends what its models read in each picture. The same rules decide here and on the page.
  const level = () => store.settings().real_check;
  function mustBeReal(readings) {
    const v = Real.decide(readings, level());
    if (v.state !== 'real') throw new UserError(Real.WHY[v.state === 'fake' ? v.reason : 'unsure'], 403);
    return v;
  }
  function scan(face) {
    const v = Real.decide(face.readings, level());
    if (v.state !== 'real') {
      const reason = v.state === 'fake' ? v.reason : 'unsure';
      store.block(store.match(face)?.id ?? null, reason, v.score, JSON.stringify(v.detail));
      return { result: 'refused', reason };
    }
    const r = store.scan(face, new Date(), v.score), jpeg = r.id && store.photo(r.id);
    return jpeg ? { ...r, photo: `data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}` } : r;
  }

  const open = {
    'GET /api/state': (req, res) => {
      const s = store.settings(), admin = isAdmin(req), device = Boolean(hosted) && isIn(req, 'device');
      if (device) giveCookie(res, 'device', cookie(req, 'device')); // so that a device in use never runs out
      const all = { company: s.company, hosted: Boolean(hosted), needsSetup: !store.raw('admin_pin'), admin, locked: Boolean(hosted) && !device && !admin };
      return all.locked ? all : { ...all, selfRegister: s.self_register, realCheck: s.real_check, old: store.hasOld(), enrolled: store.employees().filter((e) => e.faces).length };
    },
    'POST /api/setup': (req, res, { body }) => {
      if (store.raw('admin_pin')) throw new UserError('Setup is already done.', 409);
      if (hosted && !(hosted.setupCode && same(body.code, hosted.setupCode))) throw new UserError('The setup code is not right. Use the link that you got for the setup.', 403);
      const least = hosted ? 8 : 4; // on the internet, strangers can try PINs too
      if (!/^\d{4,12}$/.test(body.pin ?? '') || body.pin.length < least) throw new UserError(`Choose a PIN of ${least} to 12 digits.`);
      store.saveSettings({ company: body.company });
      const salt = randomBytes(16).toString('hex');
      store.setRaw('admin_pin', `${salt}:${hash(body.pin, salt).toString('hex')}`);
      letIn(req, res, 'admin');
    },
    'POST /api/login': (req, res, { body }) => { checkPin(req, body.pin); letIn(req, res, 'admin'); },
    'POST /api/logout': (req) => { const c = cookie(req, 'admin'); if (c) db.prepare("DELETE FROM visitors WHERE id = ? AND kind = 'admin'").run(digest(c)); },
    // Allows the device this comes from to take attendance. It does not open the admin.
    'POST /api/devices': (req, res, { body }) => {
      if (!hosted) throw new UserError('Not found.', 404);
      checkPin(req, body.pin); letIn(req, res, 'device');
    },
  };
  const portal = {
    'POST /api/register/check': (req, res, { body }) => { store.canRegister(body, isAdmin(req)); },
    'POST /api/register': (req, res, { body }) => { mustBeReal(body.readings); return store.register(body, isAdmin(req)); },
    'GET /api/today': () => store.todayList(),
    'POST /api/scan': (req, res, { body }) => scan(body),
  };
  const admin = {
    'GET /api/employees': () => store.employees(),
    // The admin vouches for the photos, so uploads skip the real face check.
    'POST /api/employees': (req, res, { body }) => store.register(body, true),
    'PUT /api/employees/:id': (req, res, { id, body }) => store.updateEmployee(Number(id), body),
    'DELETE /api/employees/:id': (req, res, { id }) => store.removeEmployee(Number(id)),
    'PUT /api/employees/:id/face': (req, res, { id, body }) => store.saveFace(Number(id), body, true),
    'GET /api/employees/:id/photo': (req, res, { id }) => {
      const jpeg = store.photo(Number(id));
      if (!jpeg) throw new UserError('No photo.', 404);
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' }).end(jpeg);
    },
    'GET /api/day': (req, res, { query }) => store.day(query.get('date') ?? dateOf(new Date())),
    'GET /api/month': (req, res, { query }) => store.month(query.get('month') ?? ''),
    'GET /api/export.csv': (req, res, { query }) => {
      const ym = query.get('month') ?? '', text = store.csv(ym);
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="attendance-${ym}.csv"` }).end(text);
    },
    'PUT /api/attendance': (req, res, { body }) => store.correct(Number(body.employee_id), String(body.date), body.marked_at),
    'GET /api/blocked': () => store.blockedList(),
    'GET /api/settings': () => store.settings(),
    'PUT /api/settings': (req, res, { body }) => store.saveSettings(body),
    'GET /api/tablets': () => ({ ...tablets.state(), cable: cable?.state() ?? null }),
    'POST /api/tablets': () => tablets.add(),
    'DELETE /api/tablets/:id': (req, res, { id }) => tablets.remove(id),
    'PUT /api/tablets/password': (req, res, { body }) => tablets.savePassword(body.password),
    'POST /api/tablets/cable': () => { if (!cable) throw new UserError('Not found.', 404); return cable.start(); },
    'GET /api/tablet.apk': async (req, res) => {
      const { size } = await stat(apk ?? '').catch(() => { throw new UserError('The app for the tablet is missing. It should be tablet/stanza-tablet.apk in the folder of this app.', 404); });
      res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Length': size, 'Content-Disposition': 'attachment; filename="stanza-tablet.apk"' });
      createReadStream(apk).pipe(res);
    },
    'GET /api/devices': () => db.prepare("SELECT id, name, made FROM visitors WHERE kind = 'device' ORDER BY made DESC").all(),
    'DELETE /api/devices/:id': (req, res, { id }) => { db.prepare("DELETE FROM visitors WHERE id = ? AND kind = 'device'").run(id); },
    'GET /api/mail': () => mail.state(),
    'PUT /api/mail': (req, res, { body }) => mail.save(body),
    'POST /api/mail/test': () => mail.test(),
    'POST /api/mail/waiting': (req, res, { body }) => mail.decide(body),
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://app'), path = decodeURIComponent(url.pathname);
    if (hosted && req.method === 'POST' && path === '/api/tablet') { // a tablet proves itself with its key
      const answer = tablets.reply(await readAll(req, 1_100_000));
      if (!answer) throw new UserError('Not found.', 404);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' }).end(answer);
      return mail.soon();
    }
    if (hosted && req.method === 'GET' && path === '/api/cron') {
      if (!hosted.cronSecret || !same(req.headers.authorization, `Bearer ${hosted.cronSecret}`)) throw new UserError('Not found.', 404);
      await mail.check();
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    }
    const id = /^\/api\/(?:employees\/(\d+)|tablets\/([0-9a-f]{16})|devices\/([0-9a-f]{64}))(?=\/|$)/.exec(path)?.slice(1).find(Boolean);
    const key = `${req.method} ${id ? path.replace(id, ':id') : path}`;
    const fn = [open, portal, admin].find((list) => Object.hasOwn(list, key))?.[key];
    if (!fn) throw new UserError('Not found.', 404);
    if (fn === admin[key] && !isAdmin(req)) throw new UserError('Sign in first.', 401);
    if (fn === portal[key] && !mayScan(req)) throw new UserError('This device may not take attendance yet. Reload the page.', 403);
    const body = req.method === 'GET' ? {} : await readBody(req);
    const out = (await fn(req, res, { id, body, query: url.searchParams })) ?? { ok: true };
    if (res.headersSent) return; // it has answered by itself
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(out));
  }
  return { handle };
}
