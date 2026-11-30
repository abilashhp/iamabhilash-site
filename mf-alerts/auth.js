// Access control for MF alerts: an access list managed by the master account,
// and passwordless sign-in with a one-time link emailed to the address.
//
// The link carries a 256-bit random token in the URL fragment (#signin=…), so it
// never reaches server logs or Referer headers, and link-scanning mail filters that
// prefetch the page can't spend it (only the page's script posts it). A token can't
// be guessed, so unlike a short code there is no attempt counter to race.
//
// MASTER_EMAIL (setting) is always allowed and is the only admin. KV keys:
//   access            { users: { [email]: { grantedAt, grantedBy } }, requests: { [email]: { at, note } } }
//   login:<sha256>    { email, expiresAt }               TTL 15 min, single use (the email holds the raw token)
//   session:<sha256>  { email, createdAt }               TTL 30 days (the cookie holds the raw token)
//   rl:<name>         { count, first, last }             rate-limit counters

export const LINK_TTL_S = 900;
export const SESSION_TTL_S = 30 * 86400;
export const COOKIE = 'mf_session';
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // randomToken(): 32 bytes, base64url, unpadded
// Sign-in emails: per address (below), per client IP (also slows probing which emails have
// access), and site-wide so a few known addresses can't exhaust the Gmail sending quota.
const CODE_LIMIT_PER_EMAIL = { max: 5, windowS: 3600, minGapS: 60 };
const CODE_LIMIT_PER_IP = { max: 20, windowS: 3600 };
const CODE_LIMIT_SITE = { max: 30, windowS: 3600 };
const EMAIL_RE = /^[^\s@<>"',;:\\]+@[^\s@<>"',;:\\]+\.[A-Za-z]{2,}$/;

export const normEmail = (e) => String(e || '').trim().toLowerCase();
export const isEmail = (e) => EMAIL_RE.test(e) && e.length <= 254;
export const masterEmail = (env) => normEmail(env.MASTER_EMAIL);
export const isAdmin = (env, email) => !!email && email === masterEmail(env);

async function sha256Hex(s) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function randomToken() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function getAccess(kv) {
  const a = (await kv.get('access', 'json')) || {};
  return { users: a.users || {}, requests: a.requests || {} };
}
export function hasAccess(env, access, email) {
  return !!email && (isAdmin(env, email) || Object.prototype.hasOwnProperty.call(access.users, email));
}

// Fixed-window counter: at most `max` events per `windowS`, and (optionally)
// `minGapS` between events. Returns seconds to wait, or 0 if allowed (and counts it).
export async function rateLimit(kv, name, { max, windowS, minGapS = 0 }, now = Date.now()) {
  const key = `rl:${name}`;
  let r = await kv.get(key, 'json');
  if (!r || now - r.first > windowS * 1000) r = { count: 0, first: now, last: 0 };
  if (minGapS && now - r.last < minGapS * 1000) return Math.ceil((r.last + minGapS * 1000 - now) / 1000);
  if (r.count >= max) return Math.ceil((r.first + windowS * 1000 - now) / 1000);
  r.count++; r.last = now;
  await kv.put(key, JSON.stringify(r), { expirationTtl: Math.max(60, windowS) });
  return 0;
}

const signInUrl = (env) => `${env.SITE_URL || 'https://www.iamabhilash.in'}/tools/mf-alerts/`;

// → { status: 'sent' } | { status: 'no-access' } | { status: 'wait', seconds } | { status: 'mail-failed', error }
// `ip` is the client address (CF-Connecting-IP); omitted in tests.
export async function requestLink(env, rawEmail, mailer, ip = '') {
  const email = normEmail(rawEmail);
  if (!isEmail(email)) throw new Error('Enter a valid email address.');
  const clientIp = String(ip).replace(/[^0-9a-fA-F:.]/g, '').slice(0, 45);
  if (clientIp) {
    const wait = await rateLimit(env.MF_KV, `code-ip:${clientIp}`, CODE_LIMIT_PER_IP);
    if (wait) return { status: 'wait', seconds: wait };
  }
  if (!hasAccess(env, await getAccess(env.MF_KV), email)) return { status: 'no-access' };
  for (const [name, limit] of [[`code:${email}`, CODE_LIMIT_PER_EMAIL], ['code-site', CODE_LIMIT_SITE]]) {
    const wait = await rateLimit(env.MF_KV, name, limit);
    if (wait) return { status: 'wait', seconds: wait };
  }
  const token = randomToken();
  await env.MF_KV.put(`login:${await sha256Hex(token)}`, JSON.stringify({ email, expiresAt: Date.now() + LINK_TTL_S * 1000 }), { expirationTtl: LINK_TTL_S });
  const link = `${signInUrl(env)}#signin=${token}`;
  const mins = LINK_TTL_S / 60;
  const text = `Sign in to MF Alerts:\n\n${link}\n\nThe link works once and expires in ${mins} minutes. If you didn't ask to sign in, ignore this email.`;
  const html = `<p>Sign in to MF Alerts:</p>`
    + `<p><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;border-radius:6px;text-decoration:none;font-weight:600;">Sign in to MF Alerts</a></p>`
    + `<p style="color:#6b7280;">The link works once and expires in ${mins} minutes. If you didn't ask to sign in, ignore this email.</p>`;
  const r = await mailer({ to: [email], subject: 'Your MF Alerts sign-in link', text, html })
    .catch((err) => ({ error: err.message }));
  if (r.skipped || r.error) return { status: 'mail-failed', error: r.skipped || r.error };
  return { status: 'sent' };
}

// → { email, token } (token = new session token); throws with a user-facing message otherwise.
export async function verifyLink(env, rawToken) {
  const expired = 'This sign-in link has expired or was already used — request a new one.';
  const t = String(rawToken || '').trim();
  if (!TOKEN_RE.test(t)) throw new Error(expired);
  const key = `login:${await sha256Hex(t)}`;
  const rec = await env.MF_KV.get(key, 'json');
  if (!rec) throw new Error(expired);
  await env.MF_KV.delete(key); // single use, spent before anything else happens
  // KV may keep a key briefly past its TTL, so the deadline is checked here too.
  if (Date.now() >= rec.expiresAt) throw new Error(expired);
  if (!hasAccess(env, await getAccess(env.MF_KV), rec.email)) throw new Error('This email no longer has access.');
  const token = randomToken();
  await env.MF_KV.put(`session:${await sha256Hex(token)}`, JSON.stringify({ email: rec.email, createdAt: new Date().toISOString() }), { expirationTtl: SESSION_TTL_S });
  return { email: rec.email, token };
}

export function sessionCookie(token, maxAge = SESSION_TTL_S) {
  return `${COOKIE}=${token}; Path=/api/mf; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}
function tokenFrom(request) {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{20,})`).exec(request.headers.get('cookie') || '');
  return m ? m[1] : null;
}
// The signed-in email, re-checked against the access list on every request so
// revoking takes effect immediately.
export async function sessionUser(env, request) {
  const token = tokenFrom(request);
  if (!token) return null;
  const s = await env.MF_KV.get(`session:${await sha256Hex(token)}`, 'json');
  if (!s || !hasAccess(env, await getAccess(env.MF_KV), s.email)) return null;
  return s.email;
}
export async function endSession(env, request) {
  const token = tokenFrom(request);
  if (token) await env.MF_KV.delete(`session:${await sha256Hex(token)}`);
}

export async function requestAccess(env, rawEmail, rawNote, mailer) {
  const email = normEmail(rawEmail);
  if (!isEmail(email)) throw new Error('Enter a valid email address.');
  const note = String(rawNote || '').trim().slice(0, 300);
  const access = await getAccess(env.MF_KV);
  if (hasAccess(env, access, email)) return { status: 'already' };
  if (access.requests[email]) return { status: 'pending' };
  if (Object.keys(access.requests).length >= 50) throw new Error('Too many pending requests right now — try again later.');
  // Caps the emails a stranger can make the master receive.
  const wait = await rateLimit(env.MF_KV, 'access-requests', { max: 10, windowS: 3600 });
  if (wait) throw new Error('Too many access requests right now — try again later.');
  access.requests[email] = { at: new Date().toISOString(), note };
  await env.MF_KV.put('access', JSON.stringify(access));
  const master = masterEmail(env);
  if (master) {
    await mailer({
      to: [master], subject: `MF Alerts: ${email} requested access`,
      text: `${email} asked to use MF Alerts.${note ? `\n\nNote: ${note}` : ''}\n\nApprove or dismiss it in the Access panel: ${signInUrl(env)}`,
      html: `<p><b>${escapeHtml(email)}</b> asked to use MF Alerts.</p>${note ? `<p>Note: ${escapeHtml(note)}</p>` : ''}<p><a href="${escapeHtml(signInUrl(env))}">Open the Access panel</a> to approve or dismiss it.</p>`,
    }).catch(() => {}); // the request is saved either way
  }
  return { status: 'requested' };
}

export async function grantAccess(env, rawEmail, by, mailer) {
  const email = normEmail(rawEmail);
  if (!isEmail(email)) throw new Error('Enter a valid email address.');
  const access = await getAccess(env.MF_KV);
  const fresh = !access.users[email] && !isAdmin(env, email);
  if (fresh) access.users[email] = { grantedAt: new Date().toISOString(), grantedBy: by };
  delete access.requests[email];
  await env.MF_KV.put('access', JSON.stringify(access));
  let invite = null;
  if (fresh) {
    invite = await mailer({
      to: [email], subject: 'You now have access to MF Alerts',
      text: `You've been given access to MF Alerts, which emails you when a mutual fund falls 5% (or a step you choose) below its 52-week high.\n\nSign in with this email address at ${signInUrl(env)}`,
      html: `<p>You've been given access to MF Alerts, which emails you when a mutual fund falls 5% (or a step you choose) below its 52-week high.</p><p><a href="${escapeHtml(signInUrl(env))}">Sign in with this email address</a>.</p>`,
    }).catch((err) => ({ error: err.message }));
  }
  return { email, invited: !!(invite && invite.id), inviteError: invite && (invite.error || invite.skipped) };
}

// Keeps the person's portfolios (alerts stop because they no longer have
// access) so re-granting restores them.
export async function revokeAccess(env, rawEmail) {
  const email = normEmail(rawEmail);
  if (isAdmin(env, email)) throw new Error("The master account can't be revoked.");
  const access = await getAccess(env.MF_KV);
  delete access.users[email];
  delete access.requests[email];
  await env.MF_KV.put('access', JSON.stringify(access));
  return { email };
}
export async function dismissRequest(env, rawEmail) {
  const access = await getAccess(env.MF_KV);
  delete access.requests[normEmail(rawEmail)];
  await env.MF_KV.put('access', JSON.stringify(access));
}

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
