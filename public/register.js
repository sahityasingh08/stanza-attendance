// First-time screen: name, room number and one look at the camera.
const { $, say } = Stage, READY = 'Fill in your name and room number, then take your photo';
let config = {}, busy = false, stream;

async function camera() {
  $('retry').hidden = true;
  try {
    say('Starting the camera');
    if (stream?.getVideoTracks()[0].readyState !== 'live') stream = await Face.camera($('video'));
    say('Loading face recognition');
    await Face.load();
    if (!busy) say(READY);
    return true;
  } catch (e) { say(e.message, 'bad'); $('retry').hidden = false; return false; }
}
$('retry').onclick = camera;

$('form').onsubmit = async (ev) => {
  ev.preventDefault();
  if (busy) return;
  const v = Object.fromEntries(new FormData($('form')));
  $('error').textContent = '';
  busy = $('take').disabled = true;
  document.activeElement?.blur(); // close the phone keyboard
  document.body.classList.add('capturing');
  try {
    await api('POST', '/api/register/check', v);
    if (!(await camera())) throw new Error($('prompt').textContent);
    const face = await Stage.capture(config.realCheck, config.old);
    const saved = await api('POST', '/api/register', { ...v, ...face, agree: true });
    $('shot').src = face.photo; $('savedName').textContent = saved.name; $('savedRoom').textContent = `Room ${saved.room}`;
    $('form').hidden = true; $('saved').hidden = false;
    say('Registered', 'good');
  } catch (e) { $('error').textContent = e.message; if ($('retry').hidden) say(READY); }
  finally { busy = $('take').disabled = false; document.body.classList.remove('capturing'); Stage.follow(null); Stage.progress(0); }
};
$('another').onclick = () => { $('form').reset(); $('form').hidden = false; $('saved').hidden = true; $('form').elements.name.focus(); say(READY); };

(async () => {
  config = await api('GET', '/api/state');
  if (config.needsSetup) return location.replace('/admin');
  if (config.locked) return location.replace('/admin#device');
  if (config.hosted) $('terms').textContent = 'I agree to my photo and face data being stored online for attendance.';
  $('company').textContent = `${config.company} registration`;
  if (!config.selfRegister && !config.admin) { $('error').textContent = 'Ask your admin to register you.'; $('take').disabled = true; }
  await camera();
})().catch((e) => { say(e.message, 'bad'); });
