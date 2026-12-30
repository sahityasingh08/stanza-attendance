// The tablet at the reception. It scans by itself and only tells the app who was marked. On this computer its door is a
// port on the local network, open only while a tablet is connected. On the internet it is the address /api/tablet.
// Both ends hold the key from the pairing code and encrypt every message with it. The other end is tablet/…/Link.kt.
import net from 'node:net';
import { createCipheriv, createDecipheriv, createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import './public/real.js';
import { UserError, dateOf } from './db.js';

const MOST = 1_000_000, ROUNDS = 200_000;
export const addresses = () => Object.values(networkInterfaces()).flat().filter((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')).map((a) => a.address);

// Both ways: the length, 12 random bytes and the encrypted text. way keeps an answer from being passed off as a question.
export function seal(key, id, way, body) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.concat([id, Buffer.from(way)]));
  const text = Buffer.concat([iv, c.update(JSON.stringify(body)), c.final(), c.getAuthTag()]), size = Buffer.alloc(4);
  size.writeUInt32BE(text.length);
  return Buffer.concat([size, text]);
}
export function unseal(key, id, way, text) {
  const d = createDecipheriv('aes-256-gcm', key, text.subarray(0, 12)).setAAD(Buffer.concat([id, Buffer.from(way)])).setAuthTag(text.subarray(-16));
  return JSON.parse(Buffer.concat([d.update(text.subarray(12, -16)), d.final()]));
}

// door is the port, or the address of the app on the internet, like https://example.vercel.app.
export function openTablets(store, door) {
  const { db } = store;
  db.exec(`CREATE TABLE IF NOT EXISTS tablets (
    id TEXT PRIMARY KEY,
    "key" TEXT NOT NULL,
    made INTEGER NOT NULL,
    seen INTEGER,           -- the last contact; empty until the pairing code was used
    about TEXT,             -- what the tablet says about itself, as JSON
    removed INTEGER NOT NULL DEFAULT 0
  )`);
  const all = () => db.prepare('SELECT * FROM tablets').all();
  const online = typeof door === 'string';
  let server = null, problem = null;

  // The students a tablet can recognise. A tablet that has this version already does not get them again.
  function students() {
    const list = (what) => db.prepare(`SELECT e.id, e.name, ${what} d FROM faces f JOIN employees e ON e.id = f.employee_id WHERE e.left_on IS NULL AND f.model = 'ir101' GROUP BY e.id HAVING f.id = MAX(f.id) ORDER BY e.id`).all();
    const version = createHash('sha256').update(JSON.stringify(list('substr(f.descriptor, 1, 60)').map(({ id, name, d }) => [id, name, d]))).digest('hex').slice(0, 16); // the first few numbers tell one face from another
    return { version, rows: () => list('f.descriptor').map(({ id, name, d }) => ({ id, name, face: Buffer.from(new Float32Array(JSON.parse(d)).buffer).toString('base64') })) };
  }

  function answer(tablet, { ask, told, list: has, about }) {
    if (tablet.removed) { db.prepare('DELETE FROM tablets WHERE id = ?').run(tablet.id); listen(); return { ask, removed: true }; }
    for (const m of told) try {
      const at = new Date(Math.min(Date.now(), m.at)), { score, detail } = Real.decide(m.readings);
      if (m.refused) store.block(m.student, m.refused, score, JSON.stringify(detail), at); else store.mark(m.student, at, m.distance, score);
    } catch (e) { console.error('Tablet:', e); } // the tablet would send it again and again, and nothing after it would arrive
    db.prepare('UPDATE tablets SET seen = ?, about = ? WHERE id = ?').run(Date.now(), JSON.stringify({ ...about, more: told.length >= 100 }), tablet.id); // more: it has not told everything yet
    if (about.gone && told.length < 100) { db.prepare('DELETE FROM tablets WHERE id = ?').run(tablet.id); listen(); return { ask, removed: true }; } // removed on the tablet itself
    if (about.ping && about.ping !== tablet.id) db.prepare('DELETE FROM tablets WHERE id = ? AND seen IS NULL').run(about.ping); // it was connected already and did not need the new code
    const now = new Date(), s = store.settings(), { rows, version } = students();
    return {
      ask, now: now.getTime(), day: dateOf(now), zone: Intl.DateTimeFormat().resolvedOptions().timeZone, company: s.company, level: s.real_check, matching: s.matching, password: store.raw('tablet_password') ?? null,
      list: version, ...(has === version ? {} : { students: rows() }), marked: db.prepare('SELECT employee_id id FROM attendance WHERE date = ?').all(dateOf(now)).map((r) => r.id),
    };
  }

  // The answer to a message: the tablet's id, the length and the encrypted question. Null when it is not from one of our tablets.
  function reply(got) {
    const id = got.subarray(0, 8), tablet = db.prepare('SELECT * FROM tablets WHERE id = ?').get(id.toString('hex'));
    if (!tablet) return null;
    const key = Buffer.from(tablet.key, 'hex');
    let ask;
    try { ask = unseal(key, id, 'ask', got.subarray(12)); } catch { return null; }
    return seal(key, id, 'answer', answer(tablet, ask));
  }
  function serve(socket) {
    let got = Buffer.alloc(0), size;
    socket.setTimeout(15_000, () => socket.destroy());
    socket.on('error', () => {});
    socket.on('data', (part) => {
      got = Buffer.concat([got, part]);
      if (got.length < 12) return;
      size ??= got.readUInt32BE(8);
      if (size < 28 || size > MOST) return socket.destroy();
      if (got.length < 12 + size) return;
      socket.removeAllListeners('data');
      try { const out = reply(got.subarray(0, 12 + size)); if (out) socket.end(out); else socket.destroy(); } catch (e) { console.error('Tablet:', e); socket.destroy(); }
    });
  }

  function listen() {
    if (online) return;
    const wanted = all().length > 0;
    if (!wanted) { server?.close(); server = null; }
    if (!wanted || server) return;
    problem = null;
    server = net.createServer(serve).on('error', (e) => { problem = e.code === 'EADDRINUSE' ? `Another program is using port ${door}. Close it, then restart this app.` : e.message; server = null; }).listen(door);
  }
  const tidy = () => db.prepare('DELETE FROM tablets WHERE seen IS NULL AND made < ?').run(Date.now() - 15 * 60_000); // codes nobody used

  function savePassword(password) {
    if (!/^\d{6,12}$/.test(password ?? '')) throw new UserError('Choose a tablet password of 6 to 12 digits.');
    const salt = randomBytes(16);
    store.setRaw('tablet_password', `${ROUNDS}:${salt.toString('base64')}:${pbkdf2Sync(password, salt, ROUNDS, 32, 'sha256').toString('base64')}`);
  }
  // The code a new tablet reads. Whoever has it can connect, so it works for 15 minutes and for one tablet.
  function add() {
    if (!store.raw('tablet_password')) throw new UserError('Choose a tablet password first.');
    tidy();
    const id = randomBytes(8), key = randomBytes(32);
    db.prepare('INSERT INTO tablets (id, key, made) VALUES (?, ?, ?)').run(id.toString('hex'), key.toString('hex'), Date.now());
    listen();
    return { id: id.toString('hex'), code: `stanza1 ${online ? `${door} 443` : `${addresses().slice(0, 4).join(',') || '127.0.0.1'} ${door}`} ${id.toString('base64url')} ${key.toString('base64url')}` };
  }
  // The tablet forgets the students at its next contact, and only then is it really gone.
  function remove(id) {
    const t = all().find((x) => x.id === id);
    if (!t) throw new UserError('Tablet not found.', 404);
    db.prepare(t.seen && !t.removed ? 'UPDATE tablets SET removed = 1 WHERE id = ?' : 'DELETE FROM tablets WHERE id = ?').run(id);
    listen();
  }
  const state = () => ({
    password: Boolean(store.raw('tablet_password')), problem,
    tablets: all().map(({ id, seen, about, removed }) => ({ id, seen, removed: Boolean(removed), ...JSON.parse(about ?? '{}') })),
    // Their face was saved by the recogniser used before, which the tablet does not have.
    unknown: db.prepare("SELECT name FROM employees e WHERE left_on IS NULL AND NOT EXISTS (SELECT 1 FROM faces WHERE employee_id = e.id AND model = 'ir101') ORDER BY name COLLATE NOCASE").all().map((e) => e.name),
  });

  // Has the tablet that was given this code been in contact, and was it locked? One that was connected already says so with ping.
  const met = (id, locked = false) => all().some((t) => { const about = JSON.parse(t.about ?? '{}'); return t.seen && (t.id === id || about.ping === id) && (!locked || about.locked); });

  tidy(); listen();
  return { add, remove, savePassword, state, met, reply, close: () => server?.close() };
}
