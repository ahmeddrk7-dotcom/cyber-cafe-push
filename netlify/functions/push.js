/* Cyber Cafe Bookings: Web Push server (Netlify Function).
   Sends a native notification to staff devices when a new booking is added, even when the app is closed.

   GET  /.netlify/functions/push?op=key                    -> { publicKey }   (VAPID public key for pushManager.subscribe)
   POST /.netlify/functions/push  (Authorization: Bearer <Firebase ID token>)
        { op:'subscribe',   sub:{endpoint,keys:{p256dh,auth}} }  -> saves this device for the signed-in user
        { op:'unsubscribe', endpoint }                             -> removes this device (on sign-out)
        { op:'notify',      ids:[bookingId...], exclude:endpoint } -> pushes new pending bookings to permitted staff
        { op:'test' }                                              -> after ~5 s, pushes a test alert to the caller's devices

   Environment variables (Netlify > Site configuration > Environment variables):
     FIREBASE_SERVICE_ACCOUNT  required: the whole service-account JSON from Firebase (raw JSON or base64)
     VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY  optional: if missing, a key pair is generated once and kept in the database at serverOnly/vapid
     VAPID_SUBJECT  optional: contact for the push services, e.g. mailto:you@example.com

   Database nodes used only by this function (the Admin SDK ignores security rules; the app never reads them):
     pushSubs/{uid}/{hash}      = { endpoint, keys, at, ua }
     pushSent/{section}/{id}    = timestamp   (so a booking is never pushed twice)
     serverOnly/vapid           = { publicKey, privateKey }   (only when the VAPID_* variables are not set) */
const admin = require('firebase-admin');
const webpush = require('web-push');
const crypto = require('crypto');

const DB_URL = 'https://cyber-cafe-bookings-9545e-default-rtdb.firebaseio.com';
const KINDS = ['room', 'sec', 'eco', 'cin', 'tbl'];
const kindOf = id => ({ r: 'room', s: 'sec', e: 'eco', c: 'cin', t: 'tbl' })[String(id || '')[0]];
const SPACES = {
  r1: ['غرفة ألفا', 'Alpha Room'], r2: ['غرفة بيتا', 'Beta Room'], r3: ['غرفة غاما', 'Gamma Room'], r4: ['غرفة سيكما', 'Sigma Room'],
  r5: ['غرفة دلتا', 'Delta Room'], r6: ['غرفة زيتا', 'Zeta Room'], s1: ['سكشن 1 - VIP', 'Section 1 - VIP'], s2: ['سكشن 2 - VIP', 'Section 2 - VIP'],
  s3: ['سكشن 3 - VIP', 'Section 3 - VIP'], e1: ['حاسبات عادي / Eco', 'Eco PCs'], c1: ['السينما', 'Cinema'], t1: ['طاولات', 'Tables']
};
const NTITLE = 'وصلك حجز جديد، شوفه / New booking received, check it out!';

let app = null, vapidReady = null;
function init() {
  if (app) return app;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw Object.assign(new Error('noserver'), { status: 503 });
  let sa;
  try { sa = JSON.parse(raw); } catch (e) { sa = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); }
  if (sa.private_key) sa.private_key = sa.private_key.replace(/\\n/g, '\n');
  app = admin.apps.length ? admin.app() : admin.initializeApp({ credential: admin.credential.cert(sa), databaseURL: DB_URL });
  return app;
}
const db = () => admin.database();

/* VAPID keys: environment first, otherwise generated once and stored server-side */
function vapid() {
  if (vapidReady) return vapidReady;
  vapidReady = (async () => {
    let pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
    if (!pub || !priv) {
      const gen = webpush.generateVAPIDKeys();
      const r = await db().ref('serverOnly/vapid').transaction(c => (c && c.publicKey && c.privateKey) ? c : { publicKey: gen.publicKey, privateKey: gen.privateKey });
      const v = r.snapshot.val();
      pub = v.publicKey; priv = v.privateKey;
    }
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@cafe-bookings.app', pub, priv);
    return pub;
  })().catch(e => { vapidReady = null; throw e; });
  return vapidReady;
}

/* same rule as the app: admin = all; missing/legacy metadata = all; {room:true,...} or ['room',...] */
function allowedKinds(u) {
  if (!u || u.role === 'admin') return KINDS.slice();
  const v = u.spaces;
  if (v == null || typeof v !== 'object') return KINDS.slice();
  const a = Object.values(v);
  if (!a.length) return KINDS.slice();
  if (a.every(x => typeof x === 'string')) return KINDS.filter(k => a.includes(k));
  return KINDS.filter(k => v[k] === true);
}
const arr = x => Array.isArray(x) ? x : (x && typeof x === 'object' ? Object.values(x) : []);
const hashOf = ep => crypto.createHash('sha256').update(String(ep)).digest('hex').slice(0, 32);
const pcsOf = b => Array.isArray(b.pcs) ? b.pcs : (b.pc ? [b.pc] : []);

function lineFor(b, by) {
  const sp = SPACES[b.space] || ['', String(b.space || '')], tl = pcsOf(b), tb = kindOf(b.space) === 'tbl';
  const tables = tb && tl.length ? ' · ' + (tl.length > 1 ? 'طاولات ' : 'طاولة ') + tl.join(', ') + ' / ' + (tl.length > 1 ? 'Tables ' : 'Table ') + tl.join(', ') : '';
  const when = b.start ? '  ·  ' + (tb && b.date ? b.date + ' ' : '') + b.start : '';
  return sp[0] + ' / ' + sp[1] + tables + '\nالعميل / Customer: ' + (b.name || '-') + when + (by ? '\nأضافه / Added by: ' + by : '');
}
function messageFor(list, by) {
  if (list.length === 1) return { title: NTITLE, body: lineFor(list[0], by), tag: 'cafe-b-' + list[0].id, type: 'booking', url: './' };
  if (list.length > 3) return { title: NTITLE, body: list.length + ' حجوزات جديدة / ' + list.length + ' new bookings', tag: 'cafe-b-' + Date.now(), type: 'booking', url: './' };
  return { title: NTITLE, body: list.map(b => lineFor(b, by)).join('\n\n'), tag: 'cafe-b-' + Date.now(), type: 'booking', url: './' };
}

/* send to every saved device of the given users; dead subscriptions (404/410) are removed */
async function sendTo(uids, payloadFor, excludeEp) {
  const all = (await db().ref('pushSubs').once('value')).val() || {};
  const jobs = [];
  for (const uid of uids) {
    const payload = payloadFor(uid);
    if (!payload) continue;
    for (const [h, s] of Object.entries(all[uid] || {})) {
      if (!s || !s.endpoint || !s.keys || s.endpoint === excludeEp) continue;
      jobs.push(webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify(payload), { TTL: 3600, urgency: 'high' })
        .then(() => 1)
        .catch(err => {
          if (err && (err.statusCode === 404 || err.statusCode === 410)) return db().ref('pushSubs/' + uid + '/' + h).remove().then(() => 0, () => 0);
          return 0;
        }));
    }
  }
  return (await Promise.all(jobs)).reduce((a, b) => a + b, 0);
}

const json = (status, obj) => ({ status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(obj) });
const reply = (status, obj) => { const r = json(status, obj); return { statusCode: r.status, headers: r.headers, body: r.body }; };

exports.handler = async event => {
  try {
    init();
    if (event.httpMethod === 'GET') return reply(200, { publicKey: await vapid() });
    if (event.httpMethod !== 'POST') return reply(405, { error: 'method' });

    const h = event.headers || {};
    const tok = String(h.authorization || h.Authorization || '').replace(/^Bearer\s+/i, '');
    if (!tok) return reply(401, { error: 'auth' });
    let uid;
    try { uid = (await admin.auth().verifyIdToken(tok)).uid; } catch (e) { return reply(401, { error: 'auth' }); }
    const me = (await db().ref('users/' + uid).once('value')).val();
    if (!me || !me.uid) return reply(403, { error: 'forbidden' });

    let body = {};
    try { body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : (event.body || '{}')); } catch (e) { return reply(400, { error: 'body' }); }
    await vapid();

    if (body.op === 'subscribe') {
      const s = body.sub || {};
      if (typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint) || s.endpoint.length > 2000 || !s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') return reply(400, { error: 'sub' });
      const hh = hashOf(s.endpoint), all = (await db().ref('pushSubs').once('value')).val() || {}, w = {};
      for (const other of Object.keys(all)) if (other !== uid && all[other] && all[other][hh]) w['pushSubs/' + other + '/' + hh] = null; /* a device belongs to whoever signed in last */
      w['pushSubs/' + uid + '/' + hh] = { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, at: Date.now(), ua: String(h['user-agent'] || '').slice(0, 160) };
      await db().ref().update(w);
      return reply(200, { ok: true });
    }

    if (body.op === 'unsubscribe') {
      if (typeof body.endpoint === 'string') await db().ref('pushSubs/' + uid + '/' + hashOf(body.endpoint)).remove();
      return reply(200, { ok: true });
    }

    if (body.op === 'test') {
      await new Promise(r => setTimeout(r, 5000)); /* time to close or minimise the app */
      const sent = await sendTo([uid], () => ({ title: NTITLE, body: 'الإشعارات تعمل حتى والتطبيق مسدود / Notifications work even when the app is closed.', tag: 'cafe-test', type: 'test', url: './' }));
      return reply(200, { ok: true, sent });
    }

    if (body.op === 'notify') {
      const section = me.section || 'main';
      const ids = arr(body.ids).slice(0, 20).map(String);
      if (!ids.length) return reply(200, { ok: true, sent: 0 });
      const bookings = arr(((await db().ref('workspaces/' + section).once('value')).val() || {}).bookings)
        .filter(b => b && b.id != null && ids.includes(String(b.id)) && b.status === 'pending' && !b.deleted && !b.h);
      /* only the sender may announce, only bookings in a category they are allowed to manage, and each booking only once */
      const mine = allowedKinds(me), fresh = [];
      for (const b of bookings) {
        if (!mine.includes(kindOf(b.space))) continue;
        const r = await db().ref('pushSent/' + section + '/' + String(b.id).replace(/[.#$\[\]\/]/g, '_')).transaction(c => c ? undefined : Date.now());
        if (r.committed) fresh.push(b);
      }
      if (!fresh.length) return reply(200, { ok: true, sent: 0 });
      const users = (await db().ref('users').once('value')).val() || {};
      const targets = Object.entries(users).filter(([k, u]) => u && u.uid && (u.section || 'main') === section).map(([k, u]) => [u.uid, allowedKinds(u)]);
      const kmap = new Map(targets);
      const sent = await sendTo([...kmap.keys()], tuid => {
        const ok = kmap.get(tuid), list = fresh.filter(b => ok.includes(kindOf(b.space)));
        return list.length ? messageFor(list, String(me.username || '').slice(0, 40)) : null;
      }, typeof body.exclude === 'string' ? body.exclude : null);
      return reply(200, { ok: true, sent });
    }

    return reply(400, { error: 'op' });
  } catch (e) {
    if (e && e.message === 'noserver') return reply(503, { error: 'noserver' });
    console.error('push function error', e);
    return reply(500, { error: 'server' });
  }
};
/* exported for tests */
exports._internal = { allowedKinds, messageFor, kindOf };
