// What the server lets whom do, on this computer and on the internet.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openStore } from '../db.js';
import { openApp, serve } from '../app.js';
import { openTablets, seal, unseal } from '../tablet.js';
import { openMail } from '../mail.js';

const SETUP = 'a1b2c3d4e5f60718', CRON = 'cron-secret-for-the-test';
const face = Array.from({ length: 512 }, (_, i) => (i === 3 ? 1 : 0));
const photo = `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(40)]).toString('base64')}`;
const readings = { n: 16, real: 0.95, paper: 0.02, screen: 0.03, device: 0, move: 1.2, seconds: 1.5 };

// A running app and visitors. Each visitor keeps cookies like a browser and has an address of its own.
async function open(t, hosted = { setupCode: SETUP, cronSecret: CRON }) {
  const store = openStore(':memory:'), tablets = openTablets(store, 'https://attendance.test'), kept = [], mail = openMail(store, tablets, { every: 0, keep: (p) => kept.push(p) });
  const app = openApp({ store, tablets, mail, hosted });
  const server = http.createServer(serve(app.handle)); await new Promise((ok) => server.listen(0, '127.0.0.1', ok)); t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const visitor = (address = '203.0.113.7') => {
    const jar = {};
    return async (method, path, body, headers = {}) => {
      const res = await fetch(base + path, { method, body: body instanceof Uint8Array ? body : method === 'GET' ? undefined : JSON.stringify(body ?? {}), headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36', 'X-Real-IP': address, Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '), ...headers } });
      for (const c of res.headers.getSetCookie()) { const [, name, value] = /^(\w+)=(\w+)/.exec(c); jar[name] = value; }
      const type = res.headers.get('content-type') ?? '', data = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
      return { status: res.status, data, cookies: res.headers.getSetCookie() };
    };
  };
  return { store, tablets, visitor, kept };
}
async function ready(t) {
  const all = await open(t), admin = all.visitor();
  assert.equal((await admin('POST', '/api/setup', { company: 'Stanza', pin: '12345678', code: SETUP })).status, 200);
  return { ...all, admin };
}

test('on this computer the portal is open, and the admin needs the PIN', async (t) => {
  const { visitor } = await open(t, null), someone = visitor(), admin = visitor();
  assert.equal((await admin('POST', '/api/setup', { company: 'Stanza', pin: '123' })).status, 400);
  const set = await admin('POST', '/api/setup', { company: 'Stanza', pin: '1234' });
  assert.equal(set.status, 200); assert.match(set.cookies[0], /^admin=\w{64}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=28800$/);
  const state = (await someone('GET', '/api/state')).data;
  assert.deepEqual([state.hosted, state.locked, state.admin, state.needsSetup, state.selfRegister], [false, false, false, false, true]);
  assert.equal((await someone('GET', '/api/today')).status, 200);
  assert.equal((await someone('POST', '/api/devices', { pin: '1234' })).status, 404); // only on the internet
  assert.equal((await someone('POST', '/api/tablet')).status, 404);
  assert.equal((await someone('GET', '/api/cron')).status, 404);
  for (const [method, path] of [['GET', '/api/employees'], ['GET', '/api/day'], ['GET', '/api/settings'], ['GET', '/api/mail'], ['GET', '/api/tablets'], ['GET', '/api/devices'], ['GET', '/api/export.csv?month=2026-12'], ['GET', '/api/tablet.apk'], ['GET', '/api/employees/1/photo'], ['PUT', '/api/settings'], ['DELETE', '/api/employees/1']])
    assert.equal((await someone(method, path)).status, 401, path);
  assert.equal((await admin('GET', '/api/employees')).status, 200);
  await admin('POST', '/api/logout'); assert.equal((await admin('GET', '/api/employees')).status, 401);
  assert.equal((await admin('POST', '/api/login', { pin: '1234' })).status, 200); assert.equal((await admin('GET', '/api/employees')).status, 200);
});

test('on the internet only somebody with the setup code can choose the PIN, and it has 8 digits', async (t) => {
  const { visitor } = await open(t), stranger = visitor('198.51.100.1'), owner = visitor();
  assert.deepEqual((await stranger('GET', '/api/state')).data, { company: 'My Company', hosted: true, needsSetup: true, admin: false, locked: true });
  assert.equal((await stranger('POST', '/api/setup', { company: 'Mine', pin: '12345678' })).status, 403);
  assert.equal((await stranger('POST', '/api/setup', { company: 'Mine', pin: '12345678', code: 'wrong' })).status, 403);
  assert.equal((await owner('POST', '/api/setup', { company: 'Stanza', pin: '1234', code: SETUP })).status, 400);
  const set = await owner('POST', '/api/setup', { company: 'Stanza', pin: '12345678', code: SETUP });
  assert.equal(set.status, 200); assert.match(set.cookies[0], /; Secure$/);
  assert.equal((await stranger('POST', '/api/setup', { company: 'Mine', pin: '87654321', code: SETUP })).status, 409);
  const none = await open(t, { cronSecret: CRON }); // the code was forgotten at Vercel
  assert.equal((await none.visitor()('POST', '/api/setup', { company: 'Mine', pin: '12345678' })).status, 403);
});

test('on the internet the portal works only on a device the admin has allowed', async (t) => {
  const { store, visitor, admin } = await ready(t), device = visitor('198.51.100.2'), scan = { descriptor: face, readings }, student = { name: 'Asha', room: '101', agree: true, descriptors: [face], photo, readings };
  for (const [method, path, body] of [['GET', '/api/today'], ['POST', '/api/scan', scan], ['POST', '/api/register/check', student], ['POST', '/api/register', student]]) assert.equal((await device(method, path, body)).status, 403, path);
  const seen = (await device('GET', '/api/state')).data;
  assert.deepEqual(seen, { company: 'Stanza', hosted: true, needsSetup: false, admin: false, locked: true }); // nothing about the students
  assert.equal((await device('POST', '/api/devices', { pin: '00000000' })).status, 401);
  const allowed = await device('POST', '/api/devices', { pin: '12345678' });
  assert.equal(allowed.status, 200); assert.match(allowed.cookies[0], /^device=\w{64}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=34560000; Secure$/);
  const now = await device('GET', '/api/state');
  assert.deepEqual([now.data.locked, now.data.admin, now.cookies.length], [false, false, 1]); // the cookie is renewed
  assert.equal((await device('POST', '/api/register', student)).status, 200);
  assert.deepEqual([(await device('POST', '/api/scan', scan)).data.result, (await device('POST', '/api/scan', scan)).data.result], ['marked', 'already']);
  assert.equal((await device('GET', '/api/today')).data.marked.length, 1);
  assert.equal((await device('GET', '/api/employees')).status, 401); // the PIN there did not open the admin
  const list = (await admin('GET', '/api/devices')).data;
  assert.deepEqual(list.map((d) => d.name), ['Chrome on Windows']);
  assert.equal((await admin('DELETE', `/api/devices/${list[0].id}`)).status, 200);
  assert.equal((await device('GET', '/api/today')).status, 403);
  assert.equal((await admin('GET', '/api/today')).status, 200); // signed in is enough
  assert.ok(!store.db.prepare('SELECT * FROM visitors').all().some((v) => v.id === '12345678'));
});

test('wrong PINs from one address have to wait, longer each time, and nobody else does', async (t) => {
  const { store, visitor, admin } = await ready(t), thief = visitor('198.51.100.3'), owner = visitor('203.0.113.9'), wait = () => Math.round((store.db.prepare("SELECT until FROM tries WHERE who = '198.51.100.3'").get().until - Date.now()) / 60e3), over = () => store.db.prepare("UPDATE tries SET until = 1 WHERE who = '198.51.100.3' AND until > 0").run();
  // All at once: only five of them count.
  const first = await Promise.all(Array.from({ length: 12 }, () => thief('POST', '/api/login', { pin: '11111111' })));
  assert.deepEqual([first.filter((r) => r.status === 401).length, first.filter((r) => r.status === 429).length], [5, 7]);
  assert.match(first.find((r) => r.status === 429).data.error, /Wait one minute/);
  assert.equal((await thief('POST', '/api/login', { pin: '12345678' })).status, 429); // not even the right one
  assert.equal((await thief('POST', '/api/devices', { pin: '12345678' })).status, 429); // nor through the other door
  assert.equal((await owner('POST', '/api/login', { pin: '12345678' })).status, 200);
  assert.equal(wait(), 1);
  const waits = []; for (let round = 0; round < 8; round++) { over(); for (let i = 0; i < 5; i++) assert.equal((await thief('POST', '/api/login', { pin: '22222222' })).status, 401); waits.push(wait()); }
  assert.deepEqual(waits, [2, 4, 8, 16, 32, 60, 60, 60]);
  over(); assert.equal((await thief('POST', '/api/login', { pin: '12345678' })).status, 200);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM tries').get().n, 0); // the right PIN clears it
  assert.equal((await admin('GET', '/api/settings')).status, 200);
});

test('a tablet talks to the app on the internet, and only one with a key', async (t) => {
  const { store, admin, visitor, kept } = await ready(t), tablet = visitor('198.51.100.4');
  await admin('POST', '/api/employees', { name: 'Asha', room: '101', agree: true, descriptors: [face], photo });
  await admin('PUT', '/api/tablets/password', { password: '482613' });
  const { id, code } = (await admin('POST', '/api/tablets')).data, [word, address, door, short, secret] = code.split(' ');
  assert.deepEqual([word, address, door], ['stanza1', 'https://attendance.test', '443']); assert.ok(code.length <= 134); // what fits into the code on the page
  const own = Buffer.from(short, 'base64url'), key = Buffer.from(secret, 'base64url');
  const ask = async (more = {}, k = key) => { const r = await tablet('POST', '/api/tablet', Buffer.concat([own, seal(k, own, 'ask', { ask: 'abc', told: [], list: '', about: { name: 'Test tablet', locked: true }, ...more })]), { 'Content-Type': 'application/octet-stream' }); return r.status === 200 ? unseal(key, own, 'answer', r.data.subarray(4)) : r.status; };
  const first = await ask(); assert.deepEqual([first.students.map((s) => s.name), first.marked], [['Asha'], []]);
  const second = await ask({ list: first.list, told: [{ student: first.students[0].id, at: Date.now(), distance: 0.5, readings }] });
  assert.deepEqual([second.students, second.marked], [undefined, [first.students[0].id]]);
  assert.equal((await admin('GET', '/api/tablets')).data.tablets[0].id, id);
  assert.equal(await ask({}, Buffer.alloc(32)), 404);
  for (const bytes of [new Uint8Array(0), new Uint8Array(5), new Uint8Array(600)]) assert.equal((await tablet('POST', '/api/tablet', bytes, { 'Content-Type': 'application/octet-stream' })).status, 404);
  assert.equal((await tablet('POST', '/api/tablet', new Uint8Array(1_200_000), { 'Content-Type': 'application/octet-stream' })).status, 413);
  await Promise.all(kept); assert.equal(kept.length, 1); // looked once whether emails are due, not at every contact
  // A new face reaches it, also when the row in the database gets the same number again.
  await admin('PUT', `/api/employees/${first.students[0].id}/face`, { descriptors: [face.map((_, i) => (i === 9 ? 1 : 0))], photo });
  assert.equal((await ask({ list: first.list })).students.length, 1);
  await admin('DELETE', `/api/tablets/${id}`); assert.equal((await ask()).removed, true); assert.equal(await ask(), 404);
  assert.equal(store.todayList().marked.length, 1);
});

test('the daily call from Vercel needs its secret', async (t) => {
  const { visitor } = await ready(t), someone = visitor();
  assert.equal((await someone('GET', '/api/cron')).status, 404);
  assert.equal((await someone('GET', '/api/cron', null, { Authorization: 'Bearer wrong' })).status, 404);
  assert.deepEqual((await someone('GET', '/api/cron', null, { Authorization: `Bearer ${CRON}` })).data, { ok: true });
  const none = await open(t, { setupCode: SETUP }); assert.equal((await none.visitor()('GET', '/api/cron', null, { Authorization: 'Bearer undefined' })).status, 404);
});
