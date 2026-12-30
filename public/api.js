async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
  } catch { throw new Error(location.protocol === 'https:' ? 'No connection to the attendance server. Check the internet connection.' : 'The attendance server is not running. Start it, then try again.'); }
  const data = await res.json().catch(() => ({ error: 'The attendance server did not answer. Try again in a minute.' }));
  if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
  return data;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const clock = (t) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')}\u00a0${h < 12 ? 'am' : 'pm'}`; };
