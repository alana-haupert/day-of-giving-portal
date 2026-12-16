// Partner Portal admin helper (Cloudflare Worker).
// Supervisors call POST /temp-password { email } with their Firebase ID token. The worker
// creates the account (or resets its password), marks the email verified, signs out any
// existing sessions, flags it so the portal asks for a new password, and returns a temporary
// password to show the supervisor once. Nothing is emailed.
//
// Secrets (wrangler secret put): SERVICE_ACCOUNT = the Firebase Admin SDK service-account JSON.
// Vars (wrangler.toml): PROJECT_ID, API_KEY (the public web API key), ALLOWED_ORIGINS, FOUNDERS.

const ITK = 'https://identitytoolkit.googleapis.com/v1';
const json = (body, status, cors) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...cors } });
const okEmail = e => typeof e === 'string' && e.length <= 120 && /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(e);

export default {
  async fetch(req, env) {
    const origin = req.headers.get('origin') || '';
    const allowed = env.ALLOWED_ORIGINS.split(',').map(s => s.trim());
    const cors = allowed.includes(origin) ? { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'POST, OPTIONS', vary: 'origin' } : {};
    if (req.method === 'OPTIONS') return new Response(null, { status: allowed.includes(origin) ? 204 : 403, headers: cors });
    const url = new URL(req.url);
    if (req.method !== 'POST' || !['/temp-password', '/notify-request'].includes(url.pathname)) return json({ error: 'Not found' }, 404, cors);
    if (!allowed.includes(origin)) return json({ error: 'Origin not allowed' }, 403, cors);
    if (url.pathname === '/notify-request') return notifyRequest(req, env, cors);
    try {
      // 1. Who is asking? Verify their Firebase ID token with Google.
      const idToken = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
      if (!idToken) return json({ error: 'Please sign in again.' }, 401, cors);
      const who = await (await fetch(`${ITK}/accounts:lookup?key=${env.API_KEY}`, { method: 'POST', headers: { 'content-type': 'application/json', referer: env.ALLOWED_ORIGINS.split(',')[0].trim() + '/' }, body: JSON.stringify({ idToken }) })).json();
      const caller = who.users && who.users[0];
      if (!caller || !caller.emailVerified) return json({ error: 'Please sign in again.' }, 401, cors);
      const me = caller.email.toLowerCase();

      // 2. Only supervisors may do this.
      const token = await googleToken(env);
      const sups = await supervisors(env, token);
      if (!sups.includes(me)) return json({ error: 'Only supervisors can set temporary passwords.' }, 403, cors);

      // 3. Whose password?
      const body = await req.json().catch(() => ({}));
      const email = String(body.email || '').trim().toLowerCase();
      if (!okEmail(email)) return json({ error: 'That email address does not look right.' }, 400, cors);
      const H = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
      const base = `${ITK}/projects/${env.PROJECT_ID}`;
      const found = await (await fetch(`${base}/accounts:lookup`, { method: 'POST', headers: H, body: JSON.stringify({ email: [email] }) })).json();
      const user = found.users && found.users[0];
      // A supervisor can't take over another supervisor's working account.
      if (user && sups.includes(email) && email !== me && user.emailVerified && user.lastLoginAt) return json({ error: 'Another supervisor has to reset their own password.' }, 403, cors);

      // 4. Create or reset, verified, with all old sessions signed out.
      const password = tempPassword();
      const r = user
        ? await fetch(`${base}/accounts:update`, { method: 'POST', headers: H, body: JSON.stringify({ localId: user.localId, password, emailVerified: true, validSince: String(Math.floor(Date.now() / 1000)) }) })
        : await fetch(`${base}/accounts`, { method: 'POST', headers: H, body: JSON.stringify({ email, password, emailVerified: true }) });
      if (!r.ok) throw new Error('Account update failed: ' + r.status + ' ' + (await r.text()).slice(0, 200));

      // 5. Flag it so the portal asks them to choose their own password.
      const doc = `https://firestore.googleapis.com/v1/projects/${env.PROJECT_ID}/databases/(default)/documents/tempPw/${encodeURIComponent(email)}`;
      const f = await fetch(doc, { method: 'PATCH', headers: H, body: JSON.stringify({ fields: { at: { integerValue: String(Date.now()) }, by: { stringValue: me } } }) });
      if (!f.ok) throw new Error('Flag write failed: ' + f.status);

      return json({ email, password, created: !user }, 200, cors);
    } catch (e) {
      console.error(e && e.stack || e);
      return json({ error: 'Something went wrong. Please try again.' }, 500, cors);
    }
  }
};

// The contact form calls POST /notify-request { id } right after saving a request. The worker
// checks that the request really exists, is new and recent, and hasn't been announced yet, marks
// it announced, then emails a short alert (no message text) to NOTIFY_TO through FormSubmit.
async function notifyRequest(req, env, cors) {
  try {
    const body = await req.json().catch(() => ({}));
    const id = String(body.id || '');
    if (!/^[A-Za-z0-9]{10,40}$/.test(id)) return json({ error: 'Bad id' }, 400, cors);
    const token = await googleToken(env), H = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
    const docUrl = `https://firestore.googleapis.com/v1/projects/${env.PROJECT_ID}/databases/(default)/documents/requests/${id}`;
    const g = await fetch(docUrl, { headers: H });
    if (!g.ok) return json({ error: 'Not found' }, 404, cors);
    const d = await g.json(), f = d.fields || {};
    const at = Date.parse(f.at?.timestampValue || '') || 0;
    if (f.notified || Date.now() - at > 15 * 60e3) return json({ ok: true, skipped: true }, 200, cors);
    // Claim it first (only succeeds if nobody changed the request since we read it), so it's sent once.
    const m = await fetch(`${docUrl}?updateMask.fieldPaths=notified&currentDocument.updateTime=${encodeURIComponent(d.updateTime)}`, { method: 'PATCH', headers: H, body: JSON.stringify({ fields: { notified: { booleanValue: true } } }) });
    if (!m.ok) return json({ ok: true, skipped: true }, 200, cors);
    const topic = f.topic?.stringValue || 'Message', partner = f.partner?.stringValue || '';
    const r = await fetch('https://formsubmit.co/ajax/' + env.NOTIFY_TO, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', referer: env.PORTAL_URL, origin: new URL(env.PORTAL_URL).origin },
      body: JSON.stringify({ _subject: 'New Partner Portal contact request: ' + topic, _template: 'box', _captcha: 'false',
        Topic: topic, Area: partner || 'Not given', Next: 'Open the Requests tab to read and reply: ' + env.PORTAL_URL + '#requests' }) });
    const txt = await r.text();
    if (!r.ok) console.error('Email failed', r.status, txt.slice(0, 300));
    return json({ ok: r.ok }, 200, cors);
  } catch (e) {
    console.error(e && e.stack || e);
    return json({ error: 'Something went wrong.' }, 500, cors);
  }
}

async function supervisors(env, token) {
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${env.PROJECT_ID}/databases/(default)/documents/config/roles`, { headers: { authorization: 'Bearer ' + token } });
  const extra = r.ok ? (((await r.json()).fields || {}).supervisors?.arrayValue?.values || []).map(v => String(v.stringValue || '').toLowerCase()) : [];
  return [...env.FOUNDERS.split(',').map(s => s.trim().toLowerCase()), ...extra];
}

// Readable temporary password, e.g. "Aggie-K7MQ-4XPN-82TR" (no 0/O/1/I/L).
function tempPassword() {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789', b = crypto.getRandomValues(new Uint8Array(12));
  const s = [...b].map(x => A[x % A.length]).join('');
  return `Aggie-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

// Google OAuth access token from the service account (cached for ~50 minutes).
let cached = { token: '', exp: 0 };
async function googleToken(env) {
  if (cached.token && Date.now() < cached.exp) return cached.token;
  const sa = JSON.parse(env.SERVICE_ACCOUNT), now = Math.floor(Date.now() / 1000);
  const enc = o => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/datastore', aud: sa.token_uri, iat: now, exp: now + 3600 });
  const pem = sa.private_key.replace(/-----[^-]+-----|\s/g, '');
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), c => c.charCodeAt(0)), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)));
  const r = await fetch(sa.token_uri, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + b64url(sig) }) });
  const j = await r.json();
  if (!j.access_token) throw new Error('Google token failed: ' + JSON.stringify(j).slice(0, 200));
  cached = { token: j.access_token, exp: Date.now() + 50 * 60e3 };
  return cached.token;
}
function b64url(bytes) { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
