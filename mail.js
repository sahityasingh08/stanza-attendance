// Emails to parents. When a day is over, the parents of every student without a mark for it get one email.
import { createTransport } from 'nodemailer';
import { UserError, addresses, dateOf, timeOf } from './db.js';

// Who takes the mail of which address. Everyone else types in their server.
const SERVERS = [
  [/@(gmail|googlemail)\.com$/i, () => ['smtp.gmail.com', 465]],
  [/@(yahoo\.[a-z.]+|ymail\.com|rocketmail\.com)$/i, () => ['smtp.mail.yahoo.com', 465]],
  [/@(icloud|me|mac)\.com$/i, () => ['smtp.mail.me.com', 587]],
  [/@zoho(?:mail)?\.(com|in|eu)$/i, ([, end]) => [`smtp.zoho.${end}`, 465]],
];
const HERE = ['localhost', '127.0.0.1', '::1']; // a mail server on this very computer needs no encryption
const DAYS = 7; // older days are not reported any more
const FEW = 5; // with fewer students it is not odd that nobody came

const longDate = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).replace(/^(\w+) /, '$1, ');
const shift = (d, by) => { const t = new Date(`${d}T12:00:00`); t.setDate(t.getDate() + by); return dateOf(t); };
const endOf = (d) => new Date(`${d}T24:00:00`).getTime();

// The app on the internet has no clock of its own (every = 0) and may run several times at once. There, keep holds it awake
// until the emails are out, and hide and show encrypt the password of the sending address.
export function openMail(store, tablets, { now = () => new Date(), every = 20_000, more = {}, keep = () => {}, hide = (v) => v, show = (v) => v } = {}) {
  const { db } = store;
  // Days that wait for the admin. choice is 'send' or 'skip' once there is one. told: the admin has got an email about it.
  db.exec('CREATE TABLE IF NOT EXISTS absence_days (date TEXT PRIMARY KEY, choice TEXT, told INTEGER NOT NULL DEFAULT 0)');
  const config = () => ({ on: false, from: '', host: '', port: 465, since: null, ...JSON.parse(store.raw('mail') ?? '{}') });
  const password = () => { const kept = store.raw('mail_password'); return kept && show(kept); };
  // What went wrong last, and when to try again. In the database, because another copy of the app may be the one that is asked.
  const trouble = () => JSON.parse(store.raw('mail_trouble') ?? 'null');
  const setTrouble = (t) => { if (t || trouble()) store.setRaw('mail_trouble', JSON.stringify(t)); };
  let running = null, checked = 0;

  function connect({ from, host, port }, password) {
    const here = HERE.includes(host);
    // The password never travels unencrypted.
    return createTransport({ pool: true, maxConnections: 1, maxMessages: Infinity, host, port, secure: port === 465, requireTLS: port !== 465 && !here, ignoreTLS: here,
      auth: password ? { user: from, pass: password } : undefined, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000, ...more });
  }
  const refused = (e) => e.code === 'EAUTH' || [530, 534, 535].includes(e.responseCode);
  function explain(e, { host, port }) {
    const says = String(e.response ?? e.message).replace(/\s+/g, ' ').slice(0, 200);
    if (refused(e)) return `${host} does not accept this address with this password.${/gmail/.test(host) ? ' It has to be an app password. The normal password of the account does not work here.' : ' Many providers want an app password here, not the normal one.'}`;
    if (!e.responseCode) return `${host} cannot be reached on port ${port}. Check the internet connection and the mail server. (${says})`;
    return `${host} answered: ${says}`;
  }

  const letter = ({ name, room }, date) => {
    const { company } = store.settings();
    return {
      subject: `No attendance for ${name} on ${longDate(date).split(', ')[1]}`,
      text: `Dear parent,\n\n${name} (Room ${room}) did not mark attendance at ${company} on ${longDate(date)}.\n\nAttendance is marked once a day with a face scan, until midnight. There was no scan of ${name} that day.\n\nThis email was sent automatically. If you have a question, please reply to it.\n\n${company}\n`,
    };
  };
  const send = (post, { from }, to, mail) => post.sendMail({ from: { name: store.settings().company, address: from }, to, headers: { 'Auto-Submitted': 'auto-generated' }, ...mail });

  // The students of a finished day whose parents have not been written to.
  const open = (date) => { const done = new Set(db.prepare('SELECT employee_id id FROM absences WHERE date = ?').all(date).map((r) => r.id)); return store.absent(date).filter((s) => !done.has(s.id)); };
  const note = (id, date, sent, trouble = null) => db.prepare('INSERT OR REPLACE INTO absences (employee_id, date, sent_at, problem) VALUES (?, ?, ?, ?)').run(id, date, sent, trouble);

  // A wrong email worries a family for nothing. So a day waits when there may be marks the computer does not know of.
  function hold(date) {
    const choice = db.prepare('SELECT choice FROM absence_days WHERE date = ?').get(date)?.choice;
    if (choice === 'send') return null;
    const silent = tablets.state().tablets.find((t) => t.seen && !t.removed && (t.seen < endOf(date) || t.more));
    if (silent) return { why: 'tablet', name: silent.name, seen: silent.seen };
    const nobody = !db.prepare('SELECT 1 FROM attendance WHERE date = ?').get(date);
    return nobody && store.employees().filter((e) => e.joined < date).length >= FEW ? { why: 'nobody' } : null;
  }
  function days(c, t = now()) {
    const list = [], today = dateOf(t);
    for (let d = [c.since ?? today, shift(today, -DAYS)].sort().at(-1); d < today; d = shift(d, 1))
      if (db.prepare('SELECT choice FROM absence_days WHERE date = ?').get(d)?.choice !== 'skip') list.push(d);
    return list;
  }

  // Only one copy of the app sends at a time. Should it stop halfway, the next one may start after six minutes.
  const turn = (t) => db.prepare("INSERT INTO settings VALUES ('mail_turn', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(value AS INTEGER) < ?").run(String(t + 360_000), t).changes > 0;

  async function run() {
    const c = config(), t = now().getTime(), due = c.on && t >= (trouble()?.again ?? 0) ? days(c).filter((date) => open(date).length) : [];
    if (!due.length || !turn(t)) return;
    let post = null; const line = () => (post ??= connect(c, password()));
    try {
      for (const date of due) {
        const left = open(date), wait = left.some((s) => s.parent_email) && hold(date);
        if (wait) { await tell(line, c, date, wait, left); continue; }
        for (const s of left) {
          if (!s.parent_email) { note(s.id, date, null, 'none'); continue; }
          if (!open(date).some((x) => x.id === s.id)) continue; // corrected meanwhile
          try { await send(line(), c, s.parent_email, letter(s, date)); } catch (e) {
            // Only this address is wrong. Everything else, like a wrong password, would happen to the others too.
            if (e.code !== 'EENVELOPE' || !(e.responseCode >= 500) || !/^RCPT/.test(e.command)) throw e;
            note(s.id, date, null, `Address refused: ${String(e.response).replace(/\s+/g, ' ').slice(0, 160)}`); continue;
          }
          note(s.id, date, `${dateOf(now())} ${timeOf(now())}`);
        }
      }
      setTrouble(null);
    } catch (e) {
      setTrouble({ text: explain(e, c), again: now().getTime() + (refused(e) ? 60 : 10) * 60_000 });
    } finally { post?.close(); store.setRaw('mail_turn', '0'); }
  }
  const check = () => (running ??= run().catch((e) => console.error('Mail:', e)).finally(() => { running = null; }));
  // On the internet this is called whenever a tablet is in contact. Looking every ten minutes is enough.
  const soon = () => { if (Date.now() - checked > 600_000) { checked = Date.now(); keep(check()); } };

  // If a day still waits after ten minutes, the sending address gets an email about it. Otherwise nobody would notice.
  async function tell(line, c, date, wait, left) {
    if (now().getTime() < endOf(date) + 600_000 || db.prepare('SELECT told FROM absence_days WHERE date = ?').get(date)?.told) return;
    await send(line(), c, c.from, {
      subject: `Emails to parents for ${longDate(date).split(', ')[1]} are waiting for you`,
      text: `${reason(wait, date)}\n\nThat is why the emails to parents have not been sent. In Admin, open Settings, Emails to parents, and choose there whether they go out. ${left.length === 1 ? '1 student has' : `${left.length} students have`} no attendance for this day.\n`,
    });
    db.prepare('INSERT INTO absence_days (date, told) VALUES (?, 1) ON CONFLICT(date) DO UPDATE SET told = 1').run(date);
  }
  const reason = ({ why, name, seen }, date) => why === 'nobody'
    ? `Nobody at all was marked on ${longDate(date)}. Maybe it was a holiday, or this app was switched off.`
    : `${name} has been out of contact since ${longDate(dateOf(new Date(seen)))}, ${timeOf(new Date(seen)).slice(0, 5)}, and may still have marks for ${longDate(date)}. If it is not used any more, remove it under Tablet.`;

  function state() {
    const { since, ...c } = config(), last = db.prepare('SELECT MAX(date) d FROM absences').get().d;
    return {
      ...c, saved: Boolean(store.raw('mail_password')), problem: c.on ? trouble()?.text ?? null : null,
      waiting: c.on ? days({ since }).map((date) => { const left = open(date), wait = left.some((s) => s.parent_email) && hold(date); return wait && { date, text: reason(wait, date), students: left.length }; }).filter(Boolean) : [],
      last: last && { date: last, ...db.prepare("SELECT COUNT(sent_at) sent, SUM(problem = 'none') none, SUM(problem IS NOT NULL AND problem != 'none') refused FROM absences WHERE date = ?").get(last) },
      missing: store.employees().filter((e) => !e.parent_email).map((e) => e.name),
    };
  }

  async function save(input) {
    const before = config(), on = Boolean(input.on);
    if (!on) { store.setRaw('mail', JSON.stringify({ ...before, on })); setTrouble(null); return state(); }
    const from = addresses(input.from);
    if (!from || from.includes(',')) throw new UserError('Enter the one address the emails are sent from.');
    if (/@(outlook|hotmail|live|msn)\./i.test(from)) throw new UserError('Outlook and Hotmail do not let apps send with a password any more. Use a Gmail address, for example.');
    const known = SERVERS.map(([sign, server]) => { const m = sign.exec(from); return m && server(m); }).find(Boolean), typed = String(input.host ?? '').trim().toLowerCase();
    const [host, port] = typed && from === before.from || typed && !known ? [typed, Number(input.port) || 465] : known ?? [];
    if (!host || !/^[a-z0-9.:-]+$/.test(host) || !(port > 0 && port < 65536)) throw new UserError('Enter the mail server of this address under "Mail server". For a company address at Google it is smtp.gmail.com with port 465.');
    const c = { on, from, host, port, since: before.on ? before.since : dateOf(now()) };
    const typedPassword = String(input.password ?? '').replace(/\s+/g, host === 'smtp.gmail.com' ? '' : ' ').trim(), secret = typedPassword || (from === before.from && host === before.host ? password() : null);
    if (!secret && !HERE.includes(host)) throw new UserError('Enter the app password of this address.');
    const post = connect(c, secret);
    try { await post.verify(); } catch (e) { throw new UserError(explain(e, c)); } finally { post.close(); }
    store.setRaw('mail', JSON.stringify(c)); if (typedPassword) store.setRaw('mail_password', hide(typedPassword));
    setTrouble(null);
    return state();
  }
  // What parents get, with a made-up student, to the sending address.
  async function test() {
    const c = config();
    if (!c.from) throw new UserError('Save the address first.');
    const post = connect(c, password()), mail = letter({ name: 'Asha Rao', room: '101' }, shift(dateOf(now()), -1));
    try { await send(post, c, c.from, { ...mail, subject: `Example: ${mail.subject}` }); } catch (e) { throw new UserError(explain(e, c)); } finally { post.close(); }
    return { to: c.from };
  }
  function decide({ date, send: yes }) {
    if (!state().waiting.some((w) => w.date === date)) throw new UserError('This day is not waiting any more. Reload the page.', 409);
    db.prepare('INSERT INTO absence_days (date, choice) VALUES (?, ?) ON CONFLICT(date) DO UPDATE SET choice = excluded.choice').run(date, yes ? 'send' : 'skip');
    if (yes) keep(check());
    return state();
  }

  const clock = every && setInterval(check, every); if (clock) clock.unref();
  return { state, save, test, decide, check, soon, close: () => clearInterval(clock) };
}
