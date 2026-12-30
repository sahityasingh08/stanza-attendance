const app = document.getElementById('app'), dialog = document.getElementById('dialog');
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const today = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const longDate = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' });
const stClass = (s) => `st st-${s.split(' ')[0]}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
let state, tab = 'add', date = today(), month = today().slice(0, 7);
let adding = null, stream = null; // the student getting a new photo, and the camera while it is on
let clocks = []; // what the page on screen repeats, stopped when another one opens

// Runs a form's action, showing any problem inside the form.
function onSubmit(form, fn) {
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const err = form.querySelector('.error'), btn = form.querySelector('[type=submit]');
    err.textContent = ''; btn.disabled = true;
    try { await fn(Object.fromEntries(new FormData(form)), form); } catch (e) { err.textContent = e.message; } finally { btn.disabled = false; }
  });
}
function openDialog(html) {
  dialog.innerHTML = html; dialog.showModal();
  dialog.querySelector('[data-close]')?.addEventListener('click', () => dialog.close());
}

function gate() {
  // On the internet: the setup needs the code from the link, and the portal sends a device that is not allowed yet here.
  const setup = state.needsSetup, allow = !setup && state.hosted && location.hash === '#device', code = /^#setup=(\w+)$/.exec(location.hash)?.[1], digits = state.hosted ? 8 : 4;
  const [title, text, button] = setup ? ['Set up attendance', 'Choose a PIN. You need it to see reports and manage students. It cannot be recovered, so keep it safe.', 'Finish setup']
    : allow ? ['Allow this device', 'Type the admin PIN once. From then on this device can take attendance, until you remove it under Settings.', 'Allow this device'] : [esc(state.company), 'Enter the admin PIN to continue.', 'Sign in'];
  app.innerHTML = `<div class="gate"><form class="sheet stack">
    <div><h1>${title}</h1><p class="sub">${text}</p></div>
    ${setup && state.hosted && !code ? '<label>Setup code<input name="code" required autocomplete="off" spellcheck="false"></label>' : ''}
    ${setup ? '<label>Company name<input name="company" value="Stanza" required maxlength="80"></label>' : ''}
    <label>${setup ? `Admin PIN (${digits} to 12 digits)` : 'Admin PIN'}<input name="pin" type="password" inputmode="numeric" required autocomplete="${setup ? 'new-password' : 'current-password'}"></label>
    ${setup ? '<label>Repeat PIN<input name="again" type="password" inputmode="numeric" required autocomplete="new-password"></label>' : ''}
    <p class="error" role="alert"></p>
    <div class="foot">${setup ? '' : allow ? '<a class="btn plain" href="/admin">Open Admin</a>' : '<a class="btn plain" href="/">Back to the portal</a>'}<button class="btn" type="submit">${button}</button></div>
  </form></div>`;
  const form = app.querySelector('form');
  form.querySelector('input').focus();
  onSubmit(form, async (v) => {
    if (setup && v.pin !== v.again) throw new Error('The two PINs do not match.');
    if (allow) { await api('POST', '/api/devices', v); return location.replace('/'); }
    await api('POST', setup ? '/api/setup' : '/api/login', { code, ...v });
    if (location.hash) history.replaceState(null, '', '/admin');
    tab = 'add';
    await boot();
  });
}

const tabs = { add: 'Add student', day: 'Daily', month: 'Monthly', people: 'Students', tablet: 'Tablet', blocked: 'Security', settings: 'Settings' };
async function render() {
  stream?.getTracks().forEach((t) => t.stop()); stream = null; clocks.forEach(clearInterval); clocks = [];
  app.innerHTML = `<header class="bar"><strong>${esc(state.company)}</strong><nav>${Object.entries(tabs).map(([k, v]) => `<button data-tab="${k}" ${k === tab ? 'aria-current="page"' : ''}>${v}</button>`).join('')}</nav><span class="away"><a href="/">Open portal</a><button id="logout">Sign out</button></span></header><main></main>`;
  app.querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => { tab = b.dataset.tab; adding = null; render(); }));
  app.querySelector('#logout').onclick = async () => { await api('POST', '/api/logout'); boot(); };
  const main = app.querySelector('main');
  try { await views[tab](main); } catch (e) {
    if (e.status === 401) return boot();
    main.innerHTML = `<p class="error" role="alert">${esc(e.message)}</p>`;
  }
}
const addPhoto = (e) => { adding = e; tab = 'add'; render(); };
const noPeople = '<div class="empty"><h2>No students yet</h2><p>Add each student once with a photo, name and room number. After that, the attendance portal fills in this register.</p><button class="btn" id="first">Add student</button></div>';
const wireFirst = (el) => { const b = el.querySelector('#first'); if (b) b.onclick = () => addPhoto(null); };

const views = {
  // Adds a student from photos or with the camera. With a student in adding, replaces their photo and face.
  async add(el) {
    const who = adding, verb = who ? 'Save photo' : 'Add student';
    el.innerHTML = `<div class="head"><div><h1>${who ? `New photo for ${esc(who.name)}` : 'Add a student'}</h1><p>Upload a clear photo taken from the front, or scan the student's face now.</p></div></div>
      <form class="add"><div class="stack">
        <div class="pair"><label>Name<input name="name" value="${esc(who?.name)}" ${who ? 'readonly' : ''} required maxlength="80" autocomplete="off" autocapitalize="words"></label>
        <label>Room No<input name="room" value="${esc(who?.room)}" ${who ? 'readonly' : ''} required maxlength="20" autocomplete="off" autocapitalize="characters"></label></div>
        ${who ? '' : '<label>Parent\'s email<small>Optional. Gets an email when this student has no attendance for a day.</small><input name="parent_email" type="email" multiple maxlength="400" autocomplete="off"></label>'}
        <div class="how" role="radiogroup" aria-label="How to add the face"><label><input type="radio" name="how" value="photo" checked><span>Upload photo</span></label><label><input type="radio" name="how" value="live"><span>Scan live</span></label></div>
        <div id="byPhoto"><label class="drop"><input type="file" accept="image/*" multiple><strong>Choose photos</strong><small>JPG or PNG with only this student in it. Two or three photos make scanning more reliable.</small></label><ul class="shots" id="shots"></ul></div>
        <p class="sub">Only add students who agreed to their photo and face data being stored ${state.hosted ? 'online' : 'on this computer'}.</p>
        <p class="error" role="alert"></p>
        <button class="btn big" type="submit">${verb}</button>
      </div>
      <section class="view" id="view" aria-label="Camera" hidden><div class="cam" id="cam"><video id="video" muted playsinline></video><div class="frame" id="frame"></div></div><div class="prompt"><div id="prompt" role="status"></div></div></section></form>`;
    const form = el.querySelector('form'), view = el.querySelector('#view'), err = el.querySelector('.error'), send = el.querySelector('[type=submit]'), files = el.querySelector('[type=file]'), drop = el.querySelector('.drop');
    const live = () => form.elements.how.value === 'live', here = () => form.isConnected;
    let photos = [];

    const showPhotos = () => {
      el.querySelector('#shots').innerHTML = photos.map((p, i) => `<li><img src="${p.photo}" alt="Photo ${i + 1}"><button type="button" class="btn plain" data-i="${i}">Remove</button></li>`).join('');
      el.querySelectorAll('#shots [data-i]').forEach((b) => (b.onclick = () => { photos.splice(b.dataset.i, 1); showPhotos(); }));
    };
    async function take(list) {
      err.textContent = ''; send.disabled = true; drop.classList.add('busy');
      const say = drop.querySelector('strong'), usual = say.textContent;
      try {
        say.textContent = 'Checking the photo';
        await Face.load();
        for (const file of [...list].slice(0, 3)) {
          const p = await Face.upload(file, state.old);
          if (photos[0] && Face.distance(photos[0].shots[0], p.shots[0]) > Face.SAME) throw new Error(`${file.name} looks like a different person. Use photos of one student.`);
          photos = [...photos, p].slice(-3); showPhotos();
        }
      } catch (e) { err.textContent = e.message; }
      finally { say.textContent = usual; send.disabled = false; drop.classList.remove('busy'); files.value = ''; }
    }
    files.onchange = () => take(files.files);
    drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
    drop.ondragleave = () => drop.classList.remove('over');
    drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); take([...e.dataTransfer.files]); };

    async function camera() {
      try {
        Stage.say('Starting the camera');
        const s = await Face.camera(view.querySelector('video'));
        if (!here() || !live()) return s.getTracks().forEach((t) => t.stop());
        stream = s; Stage.say('Loading face recognition');
        await Face.load();
        if (here()) Stage.say('Ready. Ask the student to look at the camera.');
      } catch (e) { if (here()) Stage.say(e.message, 'bad'); throw e; }
    }
    form.querySelectorAll('[name=how]').forEach((r) => (r.onchange = async () => {
      err.textContent = ''; view.hidden = !live(); el.querySelector('#byPhoto').hidden = live(); send.textContent = live() ? (who ? 'Scan face and save' : 'Scan face and add') : verb;
      stream?.getTracks().forEach((t) => t.stop()); stream = null;
      if (live()) { send.disabled = true; await camera().catch(() => {}); send.disabled = false; } // the camera view shows what went wrong
    }));

    onSubmit(form, async ({ name, room, parent_email }) => {
      if (!who) await api('POST', '/api/register/check', { name, room, parent_email });
      let face;
      if (live()) {
        if (stream?.getVideoTracks()[0].readyState !== 'live') await camera();
        view.scrollIntoView({ block: 'center' });
        face = await Stage.capture(state.realCheck, state.old);
        Stage.follow(null); Stage.progress(0);
      } else {
        if (!photos.length) throw new Error('Choose at least one photo first.');
        face = { descriptors: photos.flatMap((p) => p.shots), old: photos[0].old, photo: photos[0].photo };
      }
      if (!here()) return;
      const { alike } = await (who ? api('PUT', `/api/employees/${who.id}/face`, face) : api('POST', '/api/employees', { name, room, parent_email, agree: true, ...face }));
      stream?.getTracks().forEach((t) => t.stop()); stream = null; adding = null;
      el.innerHTML = `<div class="added" role="status"><img src="${face.photo}" alt=""><div><h1>${esc(name)}</h1><p>Room ${esc(room)}</p><p><strong>${who ? 'Photo saved.' : 'Added.'}</strong> They can mark attendance at the portal now.</p>${alike ? `<p>Looks a lot like ${esc(alike)}. If they are the same person, remove one of them under Students.</p>` : ''}<button class="btn" id="more">Add another student</button></div></div>`;
      el.querySelector('#more').onclick = () => addPhoto(null);
    });
  },

  async day(el) {
    const rows = await api('GET', `/api/day?date=${date}`);
    const n = (s) => rows.filter((r) => r.status === s).length, came = rows.filter((r) => r.marked_at).length;
    const bits = ['Late', 'Absent', 'Not marked yet'].filter(n).map((k) => `${n(k)} ${k.toLowerCase()}`).join(', ');
    el.innerHTML = `<div class="head"><div><h1>${longDate(date)}</h1><p>${rows.length ? `${came} of ${rows.length} marked${bits && `. ${bits}`}.` : 'Nobody on the register for this day.'}</p></div>
      <div class="tools"><input type="date" aria-label="Date" value="${date}" max="${today()}"></div></div>` +
      (rows.length ? `<div class="scroll"><table class="cards brief"><thead><tr><th>Student</th><th>Room No</th><th>Marked at</th><th>Status</th><th></th></tr></thead><tbody>${rows.map((r, i) => `<tr>
        <td class="main"><strong>${esc(r.name)}</strong></td><td data-k="Room No">${esc(r.room)}</td><td data-k="Marked at">${clock(r.marked_at) || '–'}</td>
        <td data-k="Status"><span class="${stClass(r.status)}">${r.status}</span>${r.corrected ? ' <span class="sub">corrected</span>' : ''}${r.mail ? `<br><span class="sub">${r.mail.sent_at ? `Parent emailed at ${clock(r.mail.sent_at.slice(11))}` : r.mail.problem === 'none' ? 'No parent email saved' : `Parent not emailed. ${esc(r.mail.problem)}`}</span>` : ''}</td>
        <td class="act"><button class="btn plain" data-i="${i}" aria-label="Correct ${esc(r.name)}">Correct</button></td></tr>`).join('')}</tbody></table></div>` : date === today() ? noPeople : '');
    el.querySelector('input').onchange = (e) => { if (e.target.value) { date = e.target.value; render(); } };
    el.querySelectorAll('[data-i]').forEach((b) => (b.onclick = () => correctForm(rows[b.dataset.i])));
    wireFirst(el);
  },

  async month(el) {
    const { dates, people } = await api('GET', `/api/month?month=${month}`);
    const letter = { Present: 'P', Late: 'L', Absent: 'A', Off: 'O', 'Not marked yet': '', '': '' };
    const rate = (p) => { const came = p.days.filter((d) => d.marked_at).length, all = came + p.days.filter((d) => d.status === 'Absent').length; return all ? `${Math.round(100 * came / all)}%` : ''; };
    const title = new Date(`${month}-15T12:00:00`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
    el.innerHTML = `<div class="head"><div><h1>${title}</h1></div><div class="tools"><input type="month" aria-label="Month" value="${month}" max="${today().slice(0, 7)}">
      ${people.length ? `<a class="btn" href="/api/export.csv?month=${month}">Download for Excel</a>` : ''}</div></div>` +
      (people.length ? `<div class="scroll"><table class="grid"><thead><tr><th>Student</th><th class="tot">Marked</th><th class="tot">Absent</th><th class="tot">Late</th><th class="tot">Rate</th>${dates.map((d) => `<th>${Number(d.slice(8))}</th>`).join('')}</tr></thead><tbody>${people.map((p) => `<tr><td><strong>${esc(p.name)}</strong> <span class="sub">${esc(p.room)}</span></td><td class="tot">${p.days.filter((d) => d.marked_at).length}</td><td class="tot">${p.days.filter((d) => d.status === 'Absent').length}</td><td class="tot">${p.days.filter((d) => d.status === 'Late').length}</td><td class="tot">${rate(p)}</td>${p.days.map((d) => `<td class="${stClass(d.status)}" title="${esc([longDate(d.date), d.status, clock(d.marked_at)].filter(Boolean).join(', '))}">${letter[d.status]}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
        <p class="key">P present, L late, A absent, O weekly off</p>` : '<div class="empty"><h2>No attendance for this month</h2><p>Pick another month, or register students first.</p></div>');
    el.querySelector('input').onchange = (e) => { if (/^\d{4}-\d\d$/.test(e.target.value)) { month = e.target.value; render(); } };
  },

  async people(el) {
    const rows = await api('GET', '/api/employees');
    el.innerHTML = `<div class="head"><div><h1>Students</h1>${rows.length ? `<p>${plural(rows.length, 'student')}, ${rows.filter((r) => r.faces).length} with a registered face</p>` : ''}</div>${rows.length ? '<div class="tools"><input type="search" placeholder="Search name or room" aria-label="Search name or room"><button class="btn" id="first">Add student</button></div>' : ''}</div>` +
      (rows.length ? `<div class="scroll"><table class="cards"><thead><tr><th>Student</th><th>Room No</th><th>Parent's email</th><th>Joined</th><th></th></tr></thead><tbody>${rows.map((r, i) => `<tr data-find="${esc(`${r.name} ${r.room}`.toLowerCase())}"><td class="main who">${r.photo ? `<img src="/api/employees/${r.id}/photo" alt="">` : '<i></i>'}<strong>${esc(r.name)}</strong></td><td data-k="Room No">${esc(r.room)}</td><td data-k="Parent's email" class="mail">${esc(r.parent_email) || '–'}</td><td data-k="Joined">${esc(r.joined)}</td>
        <td class="act"><button class="btn ${r.faces ? 'plain' : ''}" data-photo="${i}">${r.photo ? 'New photo' : 'Add photo'}</button><button class="btn plain" data-edit="${i}">Edit</button><button class="btn plain danger" data-del="${i}">Remove</button></td></tr>`).join('')}</tbody></table></div>` : noPeople);
    el.querySelectorAll('[data-photo]').forEach((b) => (b.onclick = () => addPhoto(rows[b.dataset.photo])));
    el.querySelectorAll('[data-edit]').forEach((b) => (b.onclick = () => employeeForm(rows[b.dataset.edit])));
    el.querySelectorAll('[data-del]').forEach((b) => (b.onclick = () => removeForm(rows[b.dataset.del])));
    const find = el.querySelector('[type=search]');
    if (find) find.oninput = () => el.querySelectorAll('[data-find]').forEach((tr) => { tr.hidden = !tr.dataset.find.includes(find.value.trim().toLowerCase()); });
    wireFirst(el);
  },

  // The tablet at the reception: its password, how to add one, and what the connected ones say about themselves.
  async tablet(el) {
    const first = await api('GET', '/api/tablets'), passwordFields = '<label>Tablet password (6 to 12 digits)<input name="password" type="password" inputmode="numeric" pattern="[0-9]{6,12}" title="6 to 12 digits" required autocomplete="new-password"></label><label>Repeat it<input name="again" type="password" inputmode="numeric" required autocomplete="new-password"></label>';
    const savePassword = async (v) => { if (v.password !== v.again) throw new Error('The two passwords do not match.'); await api('PUT', '/api/tablets/password', { password: v.password }); };
    el.innerHTML = `<div class="head"><div><h1>Reception tablet</h1><p>It scans by itself, then shows and says the student's name. ${state.hosted ? 'Without internet' : 'While this computer is off'} it keeps going, and sends its marks later.</p>${first.password ? '<p>To change its volume or Wi-Fi, or to close the app, hold a finger on its screen for three seconds and type the tablet password.</p>' : ''}</div>${first.password ? '<div class="tools"><button class="btn plain" id="change">Change tablet password</button></div>' : ''}</div>`;
    if (!first.password) {
      el.insertAdjacentHTML('beforeend', `<form class="sheet stack"><h2>First, choose a tablet password</h2><p>Nobody can close, change or remove the app on the tablet without it. It is not your admin PIN.</p>${passwordFields}<p class="error" role="alert"></p><div class="foot"><button class="btn" type="submit">Save password</button></div></form>`);
      return onSubmit(el.querySelector('form'), async (v) => { await savePassword(v); await render(); });
    }
    // Only a computer with a cable can give the app Android's rights over the tablet, so on the internet that part is told, not done.
    el.insertAdjacentHTML('beforeend', state.hosted ? `<div id="tablets"></div><div class="ways">
      <section class="way"><h2>Connect a tablet</h2>
        <ol><li>On the tablet, open <strong>${esc(location.host)}/stanza-tablet.apk</strong> in the browser and install the app.</li><li>Open the app and hold the tablet's front camera in front of the code.</li></ol>
        <div class="tools"><button class="btn" id="code">Show the code</button><a class="btn plain" href="/stanza-tablet.apk">Save the app file</a></div></section>
      <section class="way"><h2>So that nobody can close or remove it</h2><p>Android gives an app this right only over a USB cable, from the version of this app that runs on a computer.</p>
        <ol><li>Start that version and set the tablet up there: Tablet, Set up by cable.</li><li>On the tablet, hold a finger on the screen for three seconds, type the tablet password and choose Connect to another computer.</li><li>Hold the tablet's front camera in front of the code from this page. It stays locked.</li></ol></section></div>`
    : `<div id="tablets"></div><div class="ways">
      <section class="way"><h2>Set up by cable</h2><p>Installs the app, locks the tablet and connects it. Android lets an app block closing and removing only if it is set up this way.</p>
        <ol><li>Take a new or reset tablet. Before you reset one, remove its Google or Samsung account under Settings, Accounts.</li><li>Switch it on, join the same Wi-Fi as this computer and skip every sign-in. Do not set a screen lock.</li><li>Under Settings, About tablet, tap Build number seven times. Then turn on USB debugging under Developer options.</li><li>Plug it into this computer and tap Allow on the tablet.</li></ol>
        <ul class="steps" role="status" hidden></ul><p class="error" role="alert"></p><button class="btn" id="cable">Set up the tablet</button></section>
      <section class="way"><h2>Without a cable</h2><p>Quicker, to try it out. People can still leave the app and remove it in Android's settings.</p>
        <ol><li>Copy the app file to the tablet, for example with a USB stick, and open it there to install it.</li><li>Open the app and hold the tablet's front camera in front of the code.</li></ol>
        <div class="tools"><a class="btn" href="/api/tablet.apk" download>Save the app file</a><button class="btn" id="code">Show the code</button></div></section></div>`);
    const list = el.querySelector('#tablets'), steps = el.querySelector('.steps'), trouble = el.querySelector('.way .error'), go = el.querySelector('#cable');
    let pairing = null;
    const show = ({ problem, tablets, unknown, cable }) => {
      const ago = (t) => { const s = (Date.now() - t) / 1000, d = new Date(t); return s < 60 ? 'Now' : `${d.toDateString() === new Date().toDateString() ? '' : `${d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}, `}${clock(d.toTimeString().slice(0, 8))}`; };
      const known = tablets.filter((t) => t.seen);
      const html = (problem ? `<p class="error" role="alert">${esc(problem)}</p>` : '') + (known.length ? `<div class="scroll"><table class="cards"><thead><tr><th>Tablet</th><th>Protection</th><th>Last contact</th><th>Battery</th><th>Students</th><th></th></tr></thead><tbody>${known.map((t) => `<tr><td class="main"><strong>${esc(t.name)}</strong>${t.pin ? '<br><span class="sub">Has a screen lock. Remove it, or it stops there after a restart.</span>' : ''}</td><td data-k="Protection"><span class="st st-${t.locked ? 'Present' : 'Late'}">${t.locked ? 'Locked' : 'Not locked'}</span></td><td data-k="Last contact">${t.removed ? 'Disconnects at its next contact' : ago(t.seen)}</td><td data-k="Battery"><span class="${t.battery < 25 && !t.power ? 'st st-Late' : ''}">${Number(t.battery)}%${t.power ? ', charging' : ''}</span></td><td data-k="Students">${Number(t.students)}</td><td class="act">${t.removed ? '' : `<button class="btn plain danger" data-off="${t.id}" data-name="${esc(t.name)}">Disconnect</button>`}</td></tr>`).join('')}</tbody></table></div>` : '')
        + (unknown.length ? `<p class="hint"><strong>${esc(new Intl.ListFormat('en').format(unknown))}</strong> ${unknown.length === 1 ? 'has' : 'have'} to scan once more at the portal${state.hosted ? '' : ' on this computer'}, or get a new photo. Then the tablet knows them too.</p>` : '');
      if (list.dataset.html !== html) { // only when something changed, so that a button does not vanish under the mouse
        list.innerHTML = list.dataset.html = html;
        list.querySelectorAll('[data-off]').forEach((b) => (b.onclick = () => disconnectForm(b.dataset.off, b.dataset.name)));
      }
      if (steps) showSteps(cable);
      if (pairing && known.some((t) => t.id === pairing)) { pairing = null; dialog.close(); }
    };
    const showSteps = (cable) => {
      steps.hidden = !cable; trouble.textContent = cable?.problem ?? ''; go.disabled = Boolean(cable && !cable.problem && cable.step < 4); go.textContent = !cable ? 'Set up the tablet' : go.disabled ? 'Setting up' : cable.problem ? 'Try again' : 'Set up another tablet';
      if (cable) steps.innerHTML = [`${cable.name ? `Found ${cable.name}` : 'Look for the tablet'}`, 'Install the app, up to two minutes', cable.open && cable.step > 2 ? `Not locked. ${cable.open}` : 'Lock the tablet', 'Connect it to this computer'].map((t, i) => `<li class="${i === 2 && cable.open && cable.step > 2 ? 'failed' : i < cable.step ? 'ready' : i === cable.step && !cable.problem ? 'busy' : ''}">${esc(i === cable.step && cable.note ? cable.note : t)}</li>`).join('');
    };
    const look = async () => { try { show(await api('GET', '/api/tablets')); } catch (e) { if (e.status === 401) boot(); } };
    show(first); clocks.push(setInterval(look, 1500));
    if (go) go.onclick = async () => { trouble.textContent = ''; go.disabled = true; try { await api('POST', '/api/tablets/cable', {}); } catch (e) { trouble.textContent = e.message; } await look(); };
    el.querySelector('#change').onclick = () => {
      openDialog(`<h2>Change the tablet password</h2><form class="stack"><p>Connected tablets take it over at their next contact.</p>${passwordFields}<p class="error" role="alert"></p><div class="foot"><button type="button" class="btn plain" data-close>Cancel</button><button class="btn" type="submit">Save password</button></div></form>`);
      onSubmit(dialog.querySelector('form'), async (v) => { await savePassword(v); dialog.close(); });
    };
    el.querySelector('#code').onclick = async () => {
      const { id, code } = await api('POST', '/api/tablets', {}); let n = 0; pairing = id;
      openDialog('<h2>Connect a tablet</h2><div class="code"></div><p>Hold the tablet\'s front camera in front of this code. It works for 15 minutes and for one tablet.</p><div class="foot"><button type="button" class="btn plain" data-close>Close</button></div>');
      const draw = () => { const box = dialog.querySelector('.code'); if (box) box.innerHTML = qr(code, n++ % 4); };
      draw(); clocks.push(setInterval(draw, 2500));
    };
  },

  async blocked(el) {
    const rows = await api('GET', '/api/blocked'), part = (v) => `${Math.round(v * 100)}%`;
    const why = { screen: 'Phone or screen', photo: 'Printed photo', unsure: 'Could not confirm a real face' };
    const old = { photo: 'Photo or screen', slow: 'Action too slow', wrong: 'Wrong action', lost: 'Face left the camera', changed: 'Face changed', many: 'More than one person' }; // from the action check
    const read = (r) => { if (!r.detail) return `Skin ${part(r.score ?? 0)}`; const d = JSON.parse(r.detail); return `Skin ${part(d.real)}, movement ${d.move.toFixed(1)}${d.device > 0 ? `, phone or print ${part(d.device)}` : ''}`; };
    el.innerHTML = `<div class="head"><div><h1>Security</h1><p>Faces the real face check refused. If a real student is here, the readings show why.</p></div><a class="btn" href="/?test">Test the check</a></div>` +
      (rows.length ? `<div class="scroll"><table class="cards"><thead><tr><th>When</th><th>Matched to</th><th>Seen as</th><th>Tries</th><th>Readings</th></tr></thead><tbody>${rows.map((r) => `<tr><td class="main">${longDate(r.at.slice(0, 10))}, ${clock(r.at.slice(11))}</td><td data-k="Matched to">${r.name ? `<strong>${esc(r.name)}</strong> <span class="sub">${esc(r.room)}</span>` : 'Nobody registered'}</td><td data-k="Seen as">${r.detail ? why[r.reason] : old[r.reason]}</td><td data-k="Tries">${r.tries}</td><td data-k="Readings">${read(r)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty"><h2>Nothing refused</h2><p>Photos, phones and screens held up to the camera appear here with the time and the student they matched.</p></div>');
  },

  async settings(el) {
    const [s, m] = await Promise.all([api('GET', '/api/settings'), api('GET', '/api/mail')]);
    el.innerHTML = `<div class="head"><h1>Settings</h1></div><form class="sheet stack">
      <label>Company name<input name="company" value="${esc(s.company)}" required maxlength="80"></label>
      <label>Shift starts<input type="time" name="shift_start" value="${s.shift_start}" required></label>
      <label>Late after (minutes)<input type="number" name="grace_minutes" value="${s.grace_minutes}" min="0" max="240" required></label>
      <fieldset><legend>Weekly off</legend><div class="days">${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d, i) => `<label class="check"><input type="checkbox" name="off" value="${i}" ${s.weekly_off.includes(i) ? 'checked' : ''}>${d}</label>`).join('')}</div></fieldset>
      <label>Face matching<select name="matching">${[['strict', 'Strict: fewer mix-ups, more retries'], ['normal', 'Normal'], ['relaxed', 'Relaxed: fewer retries, more mix-ups']].map(([v, t]) => `<option value="${v}" ${v === s.matching ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
      <label>Real face check<small>Refuses photos, phones and screens. Students only look at the camera.</small><select name="real_check">${[['normal', 'Normal'], ['strict', 'Strict: slower, may refuse real students in poor light'], ['off', 'Off: photos can mark attendance']].map(([v, t]) => `<option value="${v}" ${v === s.real_check ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
      <label class="check"><input type="checkbox" name="self_register" ${s.self_register ? 'checked' : ''}><span>Let students register themselves<br><small>Turn this off once everyone is registered, so only you can add students.</small></span></label>
      <p class="error" role="alert"></p><div class="foot"><span id="saved" role="status" class="sub"></span><button class="btn" type="submit">Save settings</button></div></form>
      <p class="key">New rules apply to scans from now on. Saved days do not change.</p><section id="mail"></section><section id="devices"></section>`;
    mailForm(el.querySelector('#mail'), m);
    if (state.hosted) await deviceList(el.querySelector('#devices'));
    onSubmit(el.querySelector('form'), async (v, form) => {
      const next = await api('PUT', '/api/settings', { ...v, weekly_off: new FormData(form).getAll('off').map(Number), self_register: 'self_register' in v });
      state.company = next.company; state.realCheck = next.real_check; app.querySelector('.bar strong').textContent = next.company;
      form.querySelector('#saved').textContent = 'Settings saved';
    });
  },
};

// On the internet: the devices that may take attendance, last in the settings.
async function deviceList(el) {
  const rows = await api('GET', '/api/devices');
  el.innerHTML = `<h2>Devices that take attendance</h2><p class="sub">No other device can open the portal. To allow one, open the portal on it and type the admin PIN there.</p>${rows.length ? `<table class="cards"><tbody>${rows.map((d) => `<tr><td class="main"><strong>${esc(d.name)}</strong><br><span class="sub">Allowed on ${new Date(d.made).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })}</span></td><td class="act"><button class="btn plain danger" data-remove="${d.id}">Remove</button></td></tr>`).join('')}</tbody></table>` : '<p>None yet. This one can open the portal while you are signed in.</p>'}<p class="error" role="alert"></p>`;
  el.querySelectorAll('[data-remove]').forEach((b) => (b.onclick = async () => { b.disabled = true; try { await api('DELETE', `/api/devices/${b.dataset.remove}`); await deviceList(el); } catch (e) { el.querySelector('.error').textContent = e.message; b.disabled = false; } }));
}

// Emails to parents, below the other settings.
function mailForm(el, m, said = '') {
  const day = (d) => longDate(d), names = (list) => esc(list.length > 8 ? `${list.slice(0, 7).join(', ')} and ${list.length - 7} more` : new Intl.ListFormat('en').format(list));
  const last = m.last && `${day(m.last.date)}: ${m.last.sent ? `${plural(m.last.sent, 'email')} sent` : 'no email sent'}${m.last.none ? `, ${m.last.none} without a parent's email` : ''}${m.last.refused ? `, ${plural(m.last.refused, 'address', 'addresses')} refused, see Daily` : ''}.`;
  el.innerHTML = `${m.waiting.map((w) => `<div class="hint ask"><p>${esc(w.text)} ${plural(w.students, 'student has', 'students have')} no attendance for that day.</p><div class="tools"><button class="btn" data-yes="${w.date}">Email their parents</button><button class="btn plain" data-no="${w.date}">Do not send</button></div></div>`).join('')}
    <form class="sheet stack"><div><h2>Emails to parents</h2><p class="sub">Just after midnight, the parents of every student without attendance for that day get an email. ${state.hosted ? 'It goes out by itself, at 1:30 am at the latest.' : 'This computer has to be on and online then. If it is not, the emails go out as soon as it is.'}</p></div>
      <label class="check"><input type="checkbox" name="on" ${m.on ? 'checked' : ''}><span>Email parents when a student has no attendance</span></label>
      <div class="stack" id="account" ${m.on ? '' : 'hidden'}>
        <label>Send from<input name="from" type="email" value="${esc(m.from)}" maxlength="200" autocomplete="off" placeholder="reception@gmail.com"></label>
        <label>App password<small>For Gmail, turn on 2-Step Verification, then create an app password at <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noopener">myaccount.google.com/apppasswords</a>. It is saved ${state.hosted ? 'encrypted' : 'on this computer'}.</small><input name="password" type="password" autocomplete="new-password" maxlength="200" placeholder="${m.saved ? 'Saved. Type a new one to change it.' : ''}"></label>
        <details><summary>Mail server</summary><p class="sub">Found by itself for Gmail, Yahoo, iCloud and Zoho. For a company address at Google, enter smtp.gmail.com and 465.</p><div class="pair"><label>Server<input name="host" value="${esc(m.host)}" maxlength="200" autocomplete="off" autocapitalize="none" spellcheck="false"></label><label>Port<input name="port" type="number" min="1" max="65535" value="${m.host ? Number(m.port) : ''}"></label></div></details>
      </div>
      ${m.problem ? `<p class="error">${esc(m.problem)}</p>` : ''}${m.on && last ? `<p>${esc(last)}</p>` : ''}${m.on && m.missing.length ? `<p class="sub">No parent's email yet: ${names(m.missing)}. Add it under Students, Edit.</p>` : ''}
      <p class="error" role="alert"></p><div class="foot"><span role="status" class="sub" id="said">${esc(said)}</span>${m.on ? '<button type="button" class="btn plain" id="example">Send me an example</button>' : ''}<button class="btn" type="submit">Save</button></div></form>`;
  const form = el.querySelector('form'), says = el.querySelector('#said'), err = el.querySelector('.error[role]');
  form.elements.on.onchange = (e) => { el.querySelector('#account').hidden = !e.target.checked; };
  form.elements.host.oninput = () => { form.elements.port.value ||= 465; };
  onSubmit(form, async (v) => { says.textContent = 'on' in v ? 'Checking the address' : ''; try { mailForm(el, await api('PUT', '/api/mail', { ...v, on: 'on' in v }), 'on' in v ? 'Saved. The address works.' : 'Saved. No emails are sent.'); } catch (e) { says.textContent = ''; el.querySelector('details').open ||= /server/i.test(e.message); throw e; } });
  const act = (b, work) => b && (b.onclick = async () => { err.textContent = ''; b.disabled = true; try { await work(); } catch (e) { err.textContent = e.message; } finally { b.disabled = false; } });
  act(el.querySelector('#example'), async () => { says.textContent = 'Sending'; try { const { to } = await api('POST', '/api/mail/test', {}); says.textContent = `Sent to ${to}`; } catch (e) { says.textContent = ''; throw e; } });
  for (const [key, yes] of [['yes', true], ['no', false]]) el.querySelectorAll(`[data-${key}]`).forEach((b) => act(b, async () => mailForm(el, await api('POST', '/api/mail/waiting', { date: b.dataset[key], send: yes }), yes ? 'The emails are on their way.' : 'No emails for that day.')));
}

function employeeForm(e) {
  openDialog(`<h2>Edit student</h2><form class="stack">
    <label>Name<input name="name" value="${esc(e.name)}" required maxlength="80"></label>
    <div class="pair"><label>Room No<input name="room" value="${esc(e.room)}" required maxlength="20"></label><label>Joined<input type="date" name="joined" value="${esc(e.joined)}" required></label></div>
    <label>Parent's email<small>Optional. Separate two addresses with a comma.</small><input name="parent_email" type="email" multiple maxlength="400" autocomplete="off" value="${esc(e.parent_email)}"></label>
    <p class="error" role="alert"></p><div class="foot"><button type="button" class="btn plain" data-close>Cancel</button><button class="btn" type="submit">Save student</button></div></form>`);
  onSubmit(dialog.querySelector('form'), async (v) => { await api('PUT', `/api/employees/${e.id}`, v); dialog.close(); await render(); });
}

function removeForm(e) {
  openDialog(`<h2>Remove ${esc(e.name)}?</h2><form class="stack"><p>Their photo and face data are erased and they can no longer scan. Past attendance stays in the register.</p>
    <p class="error" role="alert"></p><div class="foot"><button type="button" class="btn plain" data-close>Cancel</button><button class="btn" type="submit">Remove student</button></div></form>`);
  onSubmit(dialog.querySelector('form'), async () => { await api('DELETE', `/api/employees/${e.id}`); dialog.close(); await render(); });
}

function disconnectForm(id, name) {
  openDialog(`<h2>Disconnect ${esc(name)}?</h2><form class="stack"><p>The tablet forgets the students and stops scanning. The attendance it already sent stays in the register.</p>
    <p class="error" role="alert"></p><div class="foot"><button type="button" class="btn plain" data-close>Cancel</button><button class="btn" type="submit">Disconnect</button></div></form>`);
  onSubmit(dialog.querySelector('form'), async () => { await api('DELETE', `/api/tablets/${id}`); dialog.close(); await render(); });
}

function correctForm(r) {
  openDialog(`<h2>Correct ${esc(r.name)}, ${longDate(date)}</h2><form class="stack">
    <label>Marked at<input type="time" name="marked_at" value="${r.marked_at?.slice(0, 5) ?? ''}"></label>
    <p class="sub">Clear the time to remove this day's attendance.</p>
    <p class="error" role="alert"></p><div class="foot"><button type="button" class="btn plain" data-close>Cancel</button><button class="btn" type="submit">Save correction</button></div></form>`);
  onSubmit(dialog.querySelector('form'), async (v) => { await api('PUT', '/api/attendance', { ...v, employee_id: r.id, date }); dialog.close(); await render(); });
}

async function boot() {
  try {
    state = await api('GET', '/api/state');
    if (state.admin) await render(); else gate();
  } catch (e) { app.innerHTML = `<div class="gate"><p class="error" role="alert">${esc(e.message)}</p></div>`; }
}
// Keep today's register live while it is on screen.
setInterval(() => { if (state?.admin && tab === 'day' && date === today() && !dialog.open && !app.querySelector('main :focus') && !document.hidden) render(); }, 15000);
boot();
