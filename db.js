// Database and attendance rules. No HTTP in here, so it can be tested on its own.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULTS = {
  company: 'My Company',
  shift_start: '09:30',
  grace_minutes: 10,
  weekly_off: [0], // 0 = Sunday
  matching: 'normal', // how alike two faces must be: 'strict', 'normal' or 'relaxed'
  real_check: 'normal', // how sure the real face check must be: 'normal', 'strict' or 'off'
  self_register: true, // allow the first-time screen without an admin
};

const pad = (n) => String(n).padStart(2, '0');
export const dateOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const timeOf = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const secs = (t) => { const [h, m, s = 0] = t.split(':').map(Number); return h * 3600 + m * 60 + s; };
const weekday = (date) => new Date(`${date}T12:00:00`).getDay();
const distance = (a, b) => { let t = 0; for (let i = 0; i < a.length; i++) t += (a[i] - b[i]) ** 2; return Math.sqrt(t); };
const mean = (list) => list[0].map((_, i) => list.reduce((t, d) => t + d[i], 0) / list.length);
const unit = (d) => { const n = Math.hypot(...d); return d.map((v) => Math.round((v / n) * 1e6) / 1e6); };

// How far apart two faces may be and still count as one person. Each recogniser has its own scale, so its numbers
// are only ever compared with its own. The numbers of 'dlib', used until December 2026, stay until the student's next scan.
//   strict, normal, relaxed   limits for a scan
//   same, alike               a new student with a registered face, or with one that needs the admin's eye
const MODELS = {
  ir101: { size: 512, strict: 1, normal: 1.07, relaxed: 1.11, same: 0.8, alike: 1.07 },
  dlib: { size: 128, strict: 0.42, normal: 0.46, relaxed: 0.5, same: 0.3, alike: 0.42 },
};

export class UserError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// Up to three addresses, as typed: "mother@example.com, father@example.com". Null when there is none.
export function addresses(text) {
  const list = String(text ?? '').split(/[\s,;]+/).filter(Boolean);
  if (list.length > 3 || list.some((a) => a.length > 200 || !/^[^@<>"(),:;\\]+@([a-z0-9-]+\.)+[a-z0-9-]{2,}$/i.test(a))) throw new UserError('Enter an email address like name@example.com. Separate two addresses with a comma.');
  return [...new Set(list)].join(', ') || null;
}

function checkNumbers(d, { size }) {
  // The new numbers always have length 1. Shorter ones, such as all zeros, would be fairly close to every face.
  if (!Array.isArray(d) || d.length !== size || !d.every(Number.isFinite) || (size === 512 && Math.abs(Math.hypot(...d) - 1) > 0.01)) throw new UserError('Face data is not valid. Reload this page.');
}

function openFile(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  return db;
}

// The name of a file, or a database that is open already: on the internet it is at Turso, see online/database.js.
export function openStore(where) {
  const db = typeof where === 'string' ? openFile(where) : where;
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings ("key" TEXT PRIMARY KEY, value TEXT NOT NULL); -- in quotes, or the driver for Turso writes KEY
    CREATE TABLE IF NOT EXISTS employees (
      id INTEGER PRIMARY KEY,
      room TEXT NOT NULL COLLATE NOCASE,
      name TEXT NOT NULL COLLATE NOCASE,
      joined TEXT NOT NULL,
      left_on TEXT,
      parent_email TEXT
    );
    CREATE TABLE IF NOT EXISTS faces (
      id INTEGER PRIMARY KEY,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      descriptor TEXT NOT NULL,
      model TEXT NOT NULL -- the recogniser that made the numbers
    );
    CREATE TABLE IF NOT EXISTS photos (
      employee_id INTEGER PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
      jpeg BLOB NOT NULL
    );
    -- One row per person per day. This is the attendance register.
    CREATE TABLE IF NOT EXISTS attendance (
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      date TEXT NOT NULL,
      marked_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('Present','Late')),
      corrected INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (employee_id, date)
    );
    -- Every accepted scan, never edited.
    CREATE TABLE IF NOT EXISTS scans (
      id INTEGER PRIMARY KEY,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      date TEXT NOT NULL,
      time TEXT NOT NULL,
      distance REAL NOT NULL
    );
    -- Scans that failed the real face check. detail holds the readings as JSON, never a picture.
    CREATE TABLE IF NOT EXISTS blocked (
      id INTEGER PRIMARY KEY,
      employee_id INTEGER REFERENCES employees(id),
      at TEXT NOT NULL,
      reason TEXT NOT NULL,
      score REAL
    );
    -- Emails to parents, one row per student and missed day. Without sent_at it did not go out, and problem says why.
    CREATE TABLE IF NOT EXISTS absences (
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      date TEXT NOT NULL,
      sent_at TEXT,
      problem TEXT,
      PRIMARY KEY (employee_id, date)
    );
  `);

  // Databases from the In/Out version: the In time becomes the marked time.
  const columns = db.prepare('PRAGMA table_info(attendance)').all().map((c) => c.name);
  if (columns.includes('in_time')) {
    db.exec(`BEGIN;
      ALTER TABLE attendance RENAME COLUMN in_time TO marked_at;
      UPDATE attendance SET status = 'Present' WHERE status = 'Half day';
      COMMIT;`);
    if (!db.prepare('SELECT 1 FROM attendance WHERE out_time IS NOT NULL').get()) db.exec('ALTER TABLE attendance DROP COLUMN out_time');
  }

  if (db.prepare('PRAGMA table_info(employees)').all().some((c) => c.name === 'department')) db.exec('ALTER TABLE employees DROP COLUMN department');

  if (!db.prepare('PRAGMA table_info(scans)').all().some((c) => c.name === 'live_score')) db.exec('ALTER TABLE scans ADD COLUMN live_score REAL');
  if (!db.prepare('PRAGMA table_info(blocked)').all().some((c) => c.name === 'detail')) db.exec('ALTER TABLE blocked ADD COLUMN detail TEXT; ALTER TABLE blocked ADD COLUMN tries INTEGER NOT NULL DEFAULT 1');

  // Databases from the USN version: the USN becomes the room number. Room-mates share a room, so it
  // is no longer unique, and SQLite can only drop that rule by building the table again.
  if (db.prepare('PRAGMA table_info(employees)').all().some((c) => c.name === 'code')) {
    db.exec(`PRAGMA foreign_keys = OFF;
      BEGIN;
      CREATE TABLE employees_new (id INTEGER PRIMARY KEY, room TEXT NOT NULL COLLATE NOCASE, name TEXT NOT NULL COLLATE NOCASE, joined TEXT NOT NULL, left_on TEXT);
      INSERT INTO employees_new SELECT id, code, name, joined, left_on FROM employees;
      DROP TABLE employees;
      ALTER TABLE employees_new RENAME TO employees;
      UPDATE settings SET value = CASE value WHEN '0.5' THEN '0.46' ELSE '0.5' END WHERE key = 'match_distance' AND value IN ('0.5', '0.56');
      COMMIT;
      PRAGMA foreign_keys = ON;`);
  }

  if (!db.prepare('PRAGMA table_info(employees)').all().some((c) => c.name === 'parent_email')) db.exec('ALTER TABLE employees ADD COLUMN parent_email TEXT');

  // Databases from before the ir101 recogniser: what they hold came from dlib, and its limit becomes a word.
  if (!db.prepare('PRAGMA table_info(faces)').all().some((c) => c.name === 'model')) db.exec("ALTER TABLE faces ADD COLUMN model TEXT NOT NULL DEFAULT 'dlib'");
  db.exec(`BEGIN;
    INSERT OR IGNORE INTO settings SELECT 'matching', CASE WHEN value < 0.46 THEN '"strict"' WHEN value < 0.5 THEN '"normal"' ELSE '"relaxed"' END FROM (SELECT CAST(value AS REAL) value FROM settings WHERE key = 'match_distance');
    DELETE FROM settings WHERE key = 'match_distance';
    COMMIT;`);

  const raw = (key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
  const setRaw = (key, value) =>
    db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);

  function settings() {
    const s = { ...DEFAULTS };
    for (const { key, value } of db.prepare('SELECT key, value FROM settings').all()) if (Object.hasOwn(s, key)) s[key] = JSON.parse(value);
    return s;
  }

  let inTx = false;
  function tx(fn) {
    if (inTx) return fn(); // already inside one
    inTx = true;
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } finally { inTx = false; }
  }

  function saveSettings(input) {
    const s = settings();
    const isTime = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
    const num = (v, lo, hi, label) => {
      const n = Number(v);
      if (v === '' || !Number.isFinite(n) || n < lo || n > hi) throw new UserError(`${label} must be between ${lo} and ${hi}.`);
      return n;
    };
    const next = {
      company: String(input.company ?? s.company).trim().slice(0, 80),
      shift_start: input.shift_start ?? s.shift_start,
      grace_minutes: num(input.grace_minutes ?? s.grace_minutes, 0, 240, 'Grace minutes'),
      matching: input.matching ?? s.matching,
      weekly_off: input.weekly_off ?? s.weekly_off,
      real_check: input.real_check ?? s.real_check,
      self_register: Boolean(input.self_register ?? s.self_register),
    };
    if (!next.company) throw new UserError('Enter a company name.');
    if (!['strict', 'normal', 'relaxed'].includes(next.matching)) throw new UserError('Choose a face matching from the list.');
    if (!['normal', 'strict', 'off'].includes(next.real_check)) throw new UserError('Choose a real face check from the list.');
    if (!isTime(next.shift_start)) throw new UserError('Enter the shift start as HH:MM.');
    if (!Array.isArray(next.weekly_off) || !next.weekly_off.every((d) => Number.isInteger(d) && d >= 0 && d <= 6))
      throw new UserError('Weekly off days are not valid.');
    tx(() => { for (const [k, v] of Object.entries(next)) setRaw(k, JSON.stringify(v)); });
    return next;
  }

  function statusFor(date, time, s = settings()) {
    if (s.weekly_off.includes(weekday(date))) return 'Present';
    return secs(time) > secs(s.shift_start) + s.grace_minutes * 60 + 59 ? 'Late' : 'Present';
  }

  // Every student with a saved face, and how far this face is from it. old holds the numbers of the recogniser used
  // before, which the page sends while a student is still saved with them.
  function compare({ descriptor, old }) {
    checkNumbers(descriptor, MODELS.ir101);
    if (old) checkNumbers(old, MODELS.dlib);
    const people = new Map();
    for (const { id, name, model, d } of db.prepare('SELECT e.id, e.name, f.model, f.descriptor d FROM faces f JOIN employees e ON e.id = f.employee_id WHERE e.left_on IS NULL').all()) {
      const known = people.get(id);
      if (model === 'dlib' && (!old || known?.model === 'ir101')) continue;
      const p = { id, name, model, distance: distance(model === 'dlib' ? old : descriptor, JSON.parse(d)) };
      if (!known || known.model !== model || p.distance < known.distance) people.set(id, p);
    }
    return [...people.values()];
  }
  // Closest first, counted in parts of a limit, so that both recognisers can be ranked together.
  const rank = (list, limit) => list.map((p) => ({ ...p, part: p.distance / MODELS[p.model][limit] })).sort((a, b) => a.part - b.part);

  // The student this is, or null when nobody is close enough or two are too alike to call.
  function match(face, strictness = settings().matching) {
    const [first, second] = rank(compare(face), strictness);
    return !first || first.part > 1 || (second && second.part - first.part < 0.06) ? null : first;
  }

  const getRow = (id, date) => db.prepare('SELECT * FROM attendance WHERE employee_id = ? AND date = ?').get(id, date);

  // The first scan of the day marks attendance. Later scans change nothing.
  function scan(face, now = new Date(), score = null) {
    const s = settings(), hit = match(face, s.matching);
    if (!hit) return { result: 'unknown' };
    const employee = db.prepare('SELECT id, room, name FROM employees WHERE id = ?').get(hit.id);
    const date = dateOf(now), time = timeOf(now);
    return tx(() => {
      const row = getRow(hit.id, date);
      if (!row) {
        db.prepare('INSERT INTO attendance (employee_id, date, marked_at, status) VALUES (?, ?, ?, ?)').run(hit.id, date, time, statusFor(date, time, s));
        db.prepare('INSERT INTO scans (employee_id, date, time, distance, live_score) VALUES (?, ?, ?, ?, ?)').run(hit.id, date, time, hit.distance, score);
      }
      // Clearly this student, but still saved by the recogniser used before: from now on the better one knows them.
      if (hit.model === 'dlib' && hit.distance < 0.4) saveNumbers(hit.id, face.descriptor);
      return { result: row ? 'already' : 'marked', ...employee, date, marked_at: row?.marked_at ?? time };
    });
  }

  // A mark the tablet made by itself, maybe hours ago without a connection. It can arrive twice, and it can be
  // earlier than a mark made here on the same day. The earliest one counts, unless the admin corrected the day.
  function mark(id, now, distance, score = null) {
    const date = dateOf(now), time = timeOf(now);
    tx(() => {
      if (!db.prepare('SELECT 1 FROM employees WHERE id = ?').get(id) || db.prepare('SELECT 1 FROM scans WHERE employee_id = ? AND date = ? AND time = ?').get(id, date, time)) return;
      db.prepare('INSERT INTO scans (employee_id, date, time, distance, live_score) VALUES (?, ?, ?, ?, ?)').run(id, date, time, distance, score);
      db.prepare(`INSERT INTO attendance (employee_id, date, marked_at, status) VALUES (?, ?, ?, ?)
        ON CONFLICT(employee_id, date) DO UPDATE SET marked_at = excluded.marked_at, status = excluded.status WHERE excluded.marked_at < marked_at AND NOT corrected`).run(id, date, time, statusFor(date, time));
    });
  }

  // id is null when the face matched nobody. The same thing again within ten minutes adds to the last row,
  // so a poster in view of the camera does not fill the list.
  function block(id, reason, score = null, detail = null, now = new Date()) {
    const at = (d) => `${dateOf(d)} ${timeOf(d)}`, last = db.prepare('SELECT * FROM blocked ORDER BY id DESC LIMIT 1').get();
    if (last && last.employee_id === id && last.reason === reason && last.at > at(new Date(now - 600_000)) && last.at <= at(now))
      db.prepare('UPDATE blocked SET at = ?, score = ?, detail = ?, tries = tries + 1 WHERE id = ?').run(at(now), score, detail, last.id);
    else db.prepare('INSERT INTO blocked (employee_id, at, reason, score, detail) VALUES ((SELECT id FROM employees WHERE id = ?), ?, ?, ?, ?)').run(id, at(now), reason, score, detail);
  }
  const blockedList = () => db.prepare('SELECT b.at, b.reason, b.score, b.detail, b.tries, e.name, e.room FROM blocked b LEFT JOIN employees e ON e.id = b.employee_id ORDER BY b.id DESC LIMIT 200').all();

  // For the portal: who has been marked today, latest first.
  function todayList(now = new Date()) {
    const marked = db.prepare('SELECT e.name, a.marked_at FROM attendance a JOIN employees e ON e.id = a.employee_id WHERE a.date = ? AND e.left_on IS NULL ORDER BY a.marked_at DESC').all(dateOf(now));
    return { marked, total: employees().length };
  }

  const employees = () => db.prepare(`
    SELECT e.*, (SELECT COUNT(*) FROM faces f WHERE f.employee_id = e.id) faces,
      EXISTS (SELECT 1 FROM photos p WHERE p.employee_id = e.id) photo
    FROM employees e WHERE left_on IS NULL ORDER BY name COLLATE NOCASE`).all();

  function activeEmployee(id) {
    const e = db.prepare('SELECT * FROM employees WHERE id = ? AND left_on IS NULL').get(id);
    if (!e) throw new UserError('Student not found.', 404);
    return e;
  }

  function cleanEmployee({ room, name, joined, parent_email }) {
    const tidy = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');
    const e = { room: tidy(room), name: tidy(name), joined: joined || dateOf(new Date()), parent_email: addresses(parent_email) };
    if (!e.name || e.name.length > 80) throw new UserError('Enter a name of up to 80 characters.');
    if (!e.room || e.room.length > 20) throw new UserError('Enter a room number of up to 20 characters.');
    checkDate(e.joined);
    return e;
  }

  function checkDate(date) {
    if (!/^\d{4}-\d\d-\d\d$/.test(date) || Number.isNaN(Date.parse(date)) || dateOf(new Date(`${date}T12:00:00`)) !== date)
      throw new UserError('Enter a valid date.');
    return date;
  }

  // Room-mates share a room, so only the same name in the same room counts as the same student.
  const sameStudent = ({ name, room }) => db.prepare('SELECT e.*, (SELECT COUNT(*) FROM faces f WHERE f.employee_id = e.id) faces FROM employees e WHERE name = ? AND room = ? AND left_on IS NULL').get(name, room);
  const taken = (e) => new UserError(`${e.name} in room ${e.room} is already registered. If this is a different person, add an initial or surname.`, 409);

  function addEmployee(input, now = new Date()) {
    const e = cleanEmployee(input);
    if (sameStudent(e)) throw taken(e);
    // Removed and added again on the same day is still the same student, so that day keeps its one mark.
    const back = db.prepare('UPDATE employees SET left_on = NULL, parent_email = ? WHERE id = (SELECT MAX(id) FROM employees WHERE name = ? AND room = ? AND left_on = ?) RETURNING id').get(e.parent_email, e.name, e.room, dateOf(now));
    if (back) return { id: back.id };
    return { id: Number(db.prepare('INSERT INTO employees (room, name, joined, parent_email) VALUES (?, ?, ?, ?)').run(e.room, e.name, e.joined, e.parent_email).lastInsertRowid) };
  }

  function updateEmployee(id, input) {
    const before = activeEmployee(id), e = cleanEmployee({ ...before, ...input }), other = sameStudent(e);
    if (other && other.id !== id) throw taken(e);
    tx(() => {
      db.prepare('UPDATE employees SET room = ?, name = ?, joined = ?, parent_email = ? WHERE id = ?').run(e.room, e.name, e.joined, e.parent_email, id);
      if (e.parent_email && before.parent_email && e.parent_email !== before.parent_email) db.prepare('DELETE FROM absences WHERE employee_id = ? AND sent_at IS NULL').run(id); // the old address was refused, so try the new one
    });
  }

  // Keeps the attendance history, erases the face data, the photo and the parent's address.
  function removeEmployee(id, now = new Date()) {
    activeEmployee(id);
    tx(() => {
      db.prepare('DELETE FROM faces WHERE employee_id = ?').run(id);
      db.prepare('DELETE FROM photos WHERE employee_id = ?').run(id);
      db.prepare('UPDATE employees SET left_on = ?, parent_email = NULL WHERE id = ?').run(dateOf(now), id);
    });
  }

  function readPhoto(photo) {
    const data = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+=*)$/.exec(photo ?? '')?.[1];
    const jpeg = data && Buffer.from(data, 'base64');
    if (!jpeg || jpeg.length > 100_000 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new UserError('Take the photo again.');
    return jpeg;
  }
  const photo = (id) => db.prepare('SELECT jpeg FROM photos WHERE employee_id = ?').get(id)?.jpeg;

  const saveNumbers = (id, descriptor) => db.prepare("INSERT INTO faces (employee_id, descriptor, model) VALUES (?, ?, 'ir101')").run(id, JSON.stringify(descriptor));
  // True while a student's face is known only from the recogniser used before.
  const hasOld = () => Boolean(db.prepare("SELECT 1 FROM employees e WHERE left_on IS NULL AND EXISTS (SELECT 1 FROM faces WHERE employee_id = e.id) AND NOT EXISTS (SELECT 1 FROM faces WHERE employee_id = e.id AND model = 'ir101')").get());

  // Returns who else looks alike. Among hundreds of students there are always some, so a student in doubt is
  // sent to the admin, and the admin is refused only when it is clearly the same face.
  function saveFace(id, { descriptors, old, photo: picture }, isAdmin = false) {
    activeEmployee(id);
    const jpeg = readPhoto(picture);
    if (!Array.isArray(descriptors) || descriptors.length < 1 || descriptors.length > 12) throw new UserError('Capture the face again.');
    descriptors.forEach((d) => checkNumbers(d, MODELS.ir101));
    if (descriptors.some((d) => distance(d, descriptors[0]) > MODELS.ir101.relaxed)) throw new UserError('The captures do not look like one person. Try again with one face in view.');
    const descriptor = unit(mean(descriptors)); // the average of several looks is steadier than any one of them
    const [near] = rank(compare({ descriptor, old }).filter((p) => p.id !== id), 'alike');
    if (near && near.distance < MODELS[near.model].same) throw new UserError(`This face is already registered to ${near.name}.`, 409);
    const alike = near?.part < 1 ? near.name : null;
    if (alike && !isAdmin) throw new UserError(`This face looks like ${alike}, who is already registered. If you are someone else, ask your admin to add you.`, 409);
    tx(() => {
      db.prepare('DELETE FROM faces WHERE employee_id = ?').run(id);
      saveNumbers(id, descriptor);
      db.prepare('INSERT INTO photos VALUES (?, ?) ON CONFLICT(employee_id) DO UPDATE SET jpeg = excluded.jpeg').run(id, jpeg);
    });
    return { alike };
  }

  // First-time registration. Never replaces a face that is already saved.
  function canRegister(input, isAdmin = false) {
    if (!isAdmin && !settings().self_register) throw new UserError('Ask your admin to register your face.', 403);
    const e = cleanEmployee({ room: input.room, name: input.name, parent_email: isAdmin ? input.parent_email : null }), found = sameStudent(e);
    if (found?.faces) throw taken(e);
    return { e, id: found?.id };
  }
  function register(input, isAdmin = false, now = new Date()) {
    if (input.agree !== true) throw new UserError('Agree to storing the photo and face data first.');
    return tx(() => {
      const { e, id } = canRegister(input, isAdmin);
      const target = id ?? addEmployee(e, now).id;
      if (id && e.parent_email) updateEmployee(id, { parent_email: e.parent_email });
      return { id: target, name: e.name, room: e.room, ...saveFace(target, input, isAdmin) };
    });
  }

  function correct(id, date, time, now = new Date()) {
    if (!db.prepare('SELECT 1 FROM employees WHERE id = ?').get(id)) throw new UserError('Student not found.', 404);
    checkDate(date);
    if (date > dateOf(now)) throw new UserError('That date has not happened yet.');
    if (!time) { db.prepare('DELETE FROM attendance WHERE employee_id = ? AND date = ?').run(id, date); return; }
    if (!/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(time)) throw new UserError('Enter a valid time.');
    const full = time.length === 5 ? `${time}:00` : time;
    db.prepare(`INSERT INTO attendance (employee_id, date, marked_at, status, corrected) VALUES (?, ?, ?, ?, 1)
      ON CONFLICT(employee_id, date) DO UPDATE SET marked_at = excluded.marked_at, status = excluded.status, corrected = 1`)
      .run(id, date, full, statusFor(date, full));
  }

  // What to show for a day with no attendance row.
  function blankStatus(e, date, today, s) {
    if (date > today || date < e.joined || (e.left_on && date >= e.left_on)) return '';
    if (s.weekly_off.includes(weekday(date))) return 'Off';
    return date === today ? 'Not marked yet' : 'Absent';
  }

  function sheet(dates, now = new Date()) {
    const s = settings(), today = dateOf(now), from = dates[0], to = dates.at(-1);
    const rows = new Map(db.prepare('SELECT * FROM attendance WHERE date BETWEEN ? AND ?').all(from, to).map((r) => [`${r.employee_id}|${r.date}`, r]));
    return db.prepare('SELECT * FROM employees WHERE joined <= ? OR id IN (SELECT employee_id FROM attendance WHERE date BETWEEN ? AND ?) ORDER BY name COLLATE NOCASE').all(to, from, to)
      .filter((e) => !e.left_on || e.left_on > from || dates.some((d) => rows.has(`${e.id}|${d}`)))
      .map((e) => ({
        id: e.id, room: e.room, name: e.name,
        days: dates.map((date) => {
          const r = rows.get(`${e.id}|${date}`);
          return { date, marked_at: r?.marked_at ?? null, corrected: Boolean(r?.corrected), status: r?.status ?? blankStatus(e, date, today, s) };
        }),
      }));
  }

  function day(date, now) {
    const mails = new Map(db.prepare('SELECT employee_id, sent_at, problem FROM absences WHERE date = ?').all(checkDate(date)).map(({ employee_id, ...m }) => [employee_id, m]));
    return sheet([date], now).map(({ days, ...e }) => ({ ...e, ...days[0], mail: mails.get(e.id) ?? null }));
  }

  // Everyone who should have come that day and has no mark for it. Someone added that very day is left out.
  const absent = (date) => settings().weekly_off.includes(weekday(date)) ? [] : db.prepare(`SELECT id, name, room, parent_email FROM employees e WHERE left_on IS NULL AND joined < ?
    AND NOT EXISTS (SELECT 1 FROM attendance WHERE employee_id = e.id AND date = ?) ORDER BY name COLLATE NOCASE`).all(date, date);

  function month(ym, now) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) throw new UserError('Enter a valid month.');
    const [y, m] = ym.split('-').map(Number);
    const dates = Array.from({ length: new Date(y, m, 0).getDate() }, (_, i) => `${ym}-${pad(i + 1)}`);
    return { dates, people: sheet(dates, now) };
  }

  function csv(ym, now) {
    // A leading =, +, - or @ would run as a formula in Excel.
    const cell = (v) => { let t = String(v ?? ''); if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`; return /[",\r\n]/.test(t) ? `"${t.replaceAll('"', '""')}"` : t; };
    const out = [['Date', 'Room No', 'Name', 'Marked at', 'Status', 'Corrected by admin']];
    for (const p of month(ym, now).people)
      for (const d of p.days) if (d.status) out.push([d.date, p.room, p.name, d.marked_at, d.status, d.corrected ? 'Yes' : '']);
    return '\ufeff' + out.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
  }

  return { db, raw, setRaw, settings, saveSettings, statusFor, match, hasOld, scan, mark, block, blockedList, todayList, employees, addEmployee, updateEmployee, removeEmployee, saveFace, photo, canRegister, register, correct, day, absent, month, csv, close: () => db.close() };
}
