// Attendance portal: look at the camera, the page checks the face is real and marks attendance.
const { $, say } = Stage, video = $('video'), trial = new URLSearchParams(location.search).has('test');
let config = {}, running = false, fails = 0, failedAt = 0, day;

let audio; // the browser only allows sound after someone has clicked the page once
document.addEventListener('pointerdown', () => { audio ??= new AudioContext(); });
function beep(good) {
  if (audio?.state !== 'running') return;
  (good ? [880, 1320] : [220]).forEach((hz, i) => {
    const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + i * 0.13;
    o.frequency.value = hz; g.gain.setValueAtTime(0.15, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.25);
    o.connect(g).connect(audio.destination); o.start(t); o.stop(t + 0.26);
  });
}
function tick() {
  const d = new Date();
  $('now').innerHTML = `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')}<small>${d.getHours() < 12 ? 'am' : 'pm'}</small>`;
  $('today').textContent = d.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  if (day && day !== d.getDate()) refresh().catch(() => {}); // at midnight the list starts again
  day = d.getDate();
}
function show(r) {
  const text = r ? `${r.result === 'already' ? 'Already marked' : 'Attendance marked'} at ${clock(r.marked_at)}` : '';
  $('done').hidden = $('punch').hidden = !r;
  if (!r) return;
  $('doneName').textContent = $('who').textContent = r.name;
  $('doneTime').textContent = $('note').textContent = text;
  $('room').textContent = `Room ${r.room}`;
  $('donePhoto').hidden = !r.photo;
  $('badge').textContent = r.name.split(/\s+/).map((w) => [...w][0] ?? '').slice(0, 2).join('').toUpperCase();
  $('badge').style.backgroundImage = r.photo ? `url(${r.photo})` : '';
  $('badge').classList.toggle('photo', Boolean(r.photo));
  if (r.photo) $('donePhoto').src = r.photo;
}
async function showToday() {
  const { marked, total } = await api('GET', '/api/today');
  $('count').textContent = `${marked.length} of ${total} marked today`;
  $('list').replaceChildren(...marked.map((m) => {
    const li = document.createElement('li'), name = document.createElement('span'), time = document.createElement('b');
    name.textContent = m.name; time.textContent = clock(m.marked_at); li.append(name, time);
    return li;
  }));
}
// Test mode, opened from the admin: shows what the check saw and marks nothing.
function showReadings({ verdict, readings: r }) {
  const words = { real: 'Real face', screen: 'Refused: phone or screen', photo: 'Refused: printed photo', unsure: 'Refused: could not confirm' }, part = (v) => `${Math.round(v * 100)}%`;
  $('verdict').textContent = words[verdict]; $('readings').dataset.verdict = verdict; $('hint').hidden = true;
  $('values').replaceChildren(...Object.entries({ 'Looks like skin': part(r.real), 'Looks like a screen': part(r.screen), 'Looks like paper': part(r.paper), 'Phone or print around the face': part(r.device ?? 0), 'Natural movement': r.move.toFixed(1), 'Time taken': `${r.seconds.toFixed(1)} s` }).flatMap(([k, v]) => { const a = document.createElement('dt'), b = document.createElement('dd'); a.textContent = k; b.textContent = v; return [a, b]; }));
  say(verdict === 'real' ? 'Real face' : Real.WHY[verdict], verdict === 'real' ? 'good' : 'bad');
}

const live = () => video.srcObject?.getVideoTracks()[0].readyState === 'live';
// Waits until this face has gone or someone else has stepped in. False if they are still there after most ms.
async function untilGone(descriptor, { least = 0, most = Infinity, onLong = () => {} } = {}) {
  const from = Date.now();
  let seen = from, told = false;
  while (live()) {
    const f = await Face.look(video), now = Date.now();
    Stage.follow(f.box);
    if (now - from > most) return false;
    if (!told && now - from > 5000) { told = true; onLong(); }
    if (f.state === 'face' && Face.distance(f.descriptor, descriptor) < Face.SAME) seen = now;
    else if (now - from > least && now - seen > (f.state === 'face' ? 300 : 1200)) break;
    await wait(120);
  }
  return true;
}

async function onePerson() {
  if (Date.now() - failedAt > 60000) fails = 0;
  if (fails >= 4) {
    Stage.follow(null);
    for (let s = 20; s > 0; s--) { say(`Too many failed checks. Try again in ${s} seconds.`, 'bad'); await wait(1000); }
    fails = 0;
  }
  const first = await Face.look(video, () => false);
  Stage.follow(first.box);
  if (first.state === 'none') {
    say(config.enrolled || trial ? 'Look at the camera to mark attendance' : 'Nobody is registered yet. Start with first-time registration.');
    return wait(120);
  }

  let there = Date.now();
  const p = await Face.person(video, {
    level: fails >= 2 && config.realCheck === 'normal' ? 'strict' : config.realCheck, old: config.old,
    say: (t) => say(t, 'busy'), progress: Stage.progress, onFrame: (f) => Stage.follow(f.box),
    stop: (f) => { if (f.state !== 'none') there = Date.now(); return !live() || Date.now() - there > 1500; },
  });
  Stage.progress(0);
  if (!p?.descriptor) return;
  if (trial) { showReadings(p); return wait(2500); }

  const r = await api('POST', '/api/scan', { descriptor: p.descriptor, old: p.old, readings: p.readings });
  if (r.result === 'refused') {
    beep(false); say(Real.WHY[r.reason], 'bad');
    // Only someone who comes back for another go counts towards the pause, not a poster on the wall.
    if (await untilGone(p.descriptor, { least: 2500, most: r.reason === 'unsure' ? 2500 : 12000 }) && r.reason !== 'unsure') { fails++; failedAt = Date.now(); }
    return;
  }
  if (r.result === 'unknown') {
    beep(false); say('Face not recognised. If this is your first time, register first.', 'bad');
    return untilGone(p.descriptor, { least: 2500, most: 5000 });
  }
  fails = 0;
  show(r); beep(true);
  say(r.result === 'already' ? `Already marked, ${r.name}` : `Thank you, ${r.name}`, 'good');
  showToday().catch(() => {});
  await untilGone(p.descriptor, { least: 2500, onLong: () => { show(null); say('Thank you. Next person, please.'); } });
  show(null);
}

async function start() {
  if (running) return;
  running = true; $('retry').hidden = true;
  let stream;
  try {
    say('Starting the camera');
    stream = await Face.camera(video);
    say('Loading face recognition');
    await Face.load();
    while (live()) {
      try { await onePerson(); } catch (e) { if (!e.status) throw e; say(e.message, 'bad'); await wait(2500); }
      await wait(30);
    }
    throw new Error('The camera was disconnected. Connect it, then try again.');
  } catch (e) {
    stream?.getTracks().forEach((t) => t.stop());
    show(null); Stage.follow(null); say(e.message, 'bad'); $('retry').hidden = false;
  } finally { running = false; }
}

$('retry').onclick = start;
$('full').hidden = !document.fullscreenEnabled;
$('full').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());
document.onfullscreenchange = () => { $('full').textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen'; };
show(null); tick(); setInterval(tick, 1000);
async function refresh() {
  config = await api('GET', '/api/state');
  if (config.needsSetup || (trial && !config.admin)) return location.replace('/admin');
  if (config.locked) return location.replace('/admin#device'); // on the internet, the admin allows each device once
  $('company').textContent = `${config.company} attendance portal`;
  $('join').hidden = trial || (!config.selfRegister && !config.admin);
  $('readings').hidden = !trial; document.querySelector('.marked').hidden = trial;
  await showToday();
}
setInterval(() => refresh().catch(() => {}), 30000);
refresh().then(() => config.needsSetup || config.locked || start()).catch((e) => { say(e.message, 'bad'); $('retry').hidden = false; $('retry').onclick = () => location.reload(); });
