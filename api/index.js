// The app on the internet, at Vercel. The pages are plain files there (online/pages.js), and only /api runs here.
import { createHash } from 'node:crypto';
import { waitUntil } from '@vercel/functions';
import { openStore, UserError } from '../db.js';
import { openApp, serve } from '../app.js';
import { openTablets, seal, unseal } from '../tablet.js';
import { openMail } from '../mail.js';
import { openRemote } from '../online/database.js';

const { TIME_ZONE, TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, SETUP_CODE, CRON_SECRET, SECRET_KEY, VERCEL_PROJECT_PRODUCTION_URL } = process.env;
process.env.TZ = TIME_ZONE || 'Asia/Kolkata'; // a day ends at midnight here, not at midnight in London

function start() {
  if (!TURSO_DATABASE_URL) throw new UserError('This app has no database yet. Connect one to the project at Vercel, then deploy it again.', 503);
  const store = openStore(openRemote(TURSO_DATABASE_URL, { authToken: TURSO_AUTH_TOKEN })), tablets = openTablets(store, `https://${VERCEL_PROJECT_PRODUCTION_URL}`);
  // The password of the sending address is encrypted with a key that the database does not have.
  const key = createHash('sha256').update(SECRET_KEY ?? '').digest(), name = Buffer.from('mail');
  const hide = (text) => { if (!SECRET_KEY) throw new UserError('SECRET_KEY is missing in the settings of the project at Vercel.', 503); return seal(key, name, 'password', text).subarray(4).toString('base64'); };
  const show = (kept) => unseal(key, name, 'password', Buffer.from(kept, 'base64'));
  const mail = openMail(store, tablets, { every: 0, keep: waitUntil, hide, show });
  return openApp({ store, tablets, mail, hosted: { setupCode: SETUP_CODE, cronSecret: CRON_SECRET } });
}

let app;
export default serve((req, res) => {
  if (req.headers.origin && req.headers.origin !== `https://${req.headers.host}`) throw new UserError('Request blocked.', 403);
  return (app ??= start()).handle(req, res);
});
