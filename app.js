// USU A Day of Giving Partner Portal: static site on GitHub Pages, sign-in and data in Firebase.
// Access is enforced by firestore.rules; this file only decides what to show.
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, onAuthStateChanged, sendSignInLinkToEmail, isSignInWithEmailLink, signInWithEmailLink, signOut, signInWithEmailAndPassword, updatePassword } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { getFirestore, collection, doc, onSnapshot, setDoc, updateDoc, deleteDoc, getDoc, getDocs, query, where, writeBatch, arrayUnion, arrayRemove } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';

const FOUNDERS = ['alana.haupert@usu.edu', 'jonathan.young@usu.edu'];
const PHASES = ['Planning', 'Story & content', 'Promotion', 'Day of giving', 'Follow-up'];
const CATS = ['Colleges', 'Statewide campuses', 'Campus Wide'];
const PORTAL = location.origin + location.pathname;
// Cloudflare Worker that creates accounts and sets temporary passwords for supervisors (admin-worker/ in the day-of-giving-portal repo).
const ADMIN_API = 'https://dog-portal-admin.aday-partner-portal.workers.dev';

const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const okUrl = u => /^https:\/\/\S+$/.test(String(u || '').trim());
const okEmail = e => /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(e || '');
const today = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
const pd = s => { if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null; const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const fmt = s => { const d = pd(s); return d ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() !== today().getFullYear() ? 'numeric' : undefined }) : ''; };
const daysTo = s => { const d = pd(s); return d ? Math.round((d - today()) / 864e5) : null; };
const when = t => t ? new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const ago = t => { if (!t) return ''; const d = Math.floor((today() - new Date(new Date(t).setHours(0, 0, 0, 0))) / 864e5); return d <= 0 ? 'Today' : d === 1 ? 'Yesterday' : d + ' days ago'; };
const toast = m => { const t = $('#toast'); t.textContent = m; t.classList.add('on'); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('on'), 4000); };

const S = { draft: {}, forms: {}, openForm: null, tasks: [], partners: [], prog: {}, notes: {}, admins: {}, act: {}, cfg: {}, contacts: [], roles: { supervisors: [] },
  email: null, uid: null, sup: false, myPids: [], pid: null, filter: 'all', view: 'home', loaded: new Set(),
  editTask: null, invite: null, confirm: null, openNote: null, linkSent: null, needEmail: false, scope: '', logged: false };

// ---------- setup ----------
if (!firebaseConfig || !firebaseConfig.apiKey || firebaseConfig.apiKey.startsWith('REPLACE')) {
  $('#main').innerHTML = '<div class="empty"><h2>Portal not configured yet</h2><p>Add the Firebase settings to firebase-config.js.</p></div>';
  throw new Error('firebase-config.js is not filled in');
}
const app = initializeApp(firebaseConfig);
// Keep people signed in across browser restarts; fall back to localStorage if IndexedDB is unavailable.
const auth = initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });
const db = getFirestore(app);

// ---------- derived ----------
const ph = t => PHASES.includes(t.phase) ? t.phase : 'Other';
const catOf = p => CATS.includes(p.category) ? p.category : 'Other';
const byName = (a, b) => String(a.name).localeCompare(String(b.name));
const catGroups = list => [...CATS, 'Other'].map(c => ({ c, ps: list.filter(p => catOf(p) === c).sort(byName) })).filter(g => g.ps.length);
const ord = t => typeof t.order === 'number' ? t.order : 1e9; // tasks without a set order keep the old due-date/title order, after ordered ones
const sorted = () => [...S.tasks].sort((a, b) => (PHASES.indexOf(ph(a)) + 1 || 9) - (PHASES.indexOf(ph(b)) + 1 || 9) || ord(a) - ord(b) || (a.due || '9').localeCompare(b.due || '9') || String(a.title).localeCompare(b.title));
const rec = (pid, tid) => (S.prog[pid] || {})[tid] || {};
function stats(pid, list = S.tasks) {
  let done = 0, late = 0, last = 0;
  for (const t of list) { const r = rec(pid, t.id); if (r.done) { done++; last = Math.max(last, r.at || 0); } else if (daysTo(t.due) < 0) late++; }
  return { total: list.length, done, late, pct: list.length ? Math.round(done / list.length * 100) : 0, last };
}
const sum = ps => { const ss = ps.map(p => stats(p.id)), t = ss.reduce((a, s) => a + s.total, 0), d = ss.reduce((a, s) => a + s.done, 0); return t ? Math.round(d / t * 100) : 0; };
const canCheck = pid => !!S.email && (S.sup || S.myPids.includes(pid));
const myPartners = () => S.partners.filter(p => S.myPids.includes(p.id));
const roleName = () => S.sup ? 'Supervisor' : S.myPids.length ? 'Admin' : 'Signed in, view only';
// Extra buttons for specific tasks: a partner's Box folder, or another page of the portal.
const TASK_LINKS = { t05: { box: true, label: 'Upload document to Box' }, t08: { href: 'https://alana-haupert.github.io/day-of-giving-portal-usubrand/#social', label: 'Plan your posts on the Social page' } };
const linkFor = (p, t) => { const o = (p.links || {})[t.id]; return okUrl(o) ? o.trim() : okUrl(t.link) ? t.link.trim() : (TASK_LINKS[t.id] || {}).box ? boxFor(p) : ''; };
const pageLink = t => { const L = TASK_LINKS[t.id]; return L && L.href ? `<a class="upl" href="${esc(L.href)}">${esc(L.label)} →</a>` : ''; };
const supList = () => [...new Set([...FOUNDERS, ...((S.roles.supervisors) || [])])];

// ---------- render ----------
function render() {
  const views = S.sup ? ['home', 'checklist', 'overview', 'activity', 'manage'] : ['home', 'checklist'];
  if (S.view === 'signin' && S.email) S.view = 'home';
  if (S.view !== 'signin' && !views.includes(S.view)) S.view = 'home';
  const labels = { home: 'Home', checklist: S.myPids.length && !S.sup ? 'My checklist' : 'Partner pages', overview: 'All partners', activity: 'Activity', manage: 'Manage' };
  $('#nav').innerHTML = views.map(v => `<a href="#${v}"${v === S.view ? ' aria-current="page"' : ''}>${labels[v]}</a>`).join('');
  $('#who').textContent = S.email ? S.email + ' · ' + roleName() : '';
  $('#authBtns').innerHTML = S.email ? '<button data-act="signout">Sign out</button>' : '<button data-act="signin">Sign in</button>';
  renderHero();
  if (S.mustChange && S.email) return renderNewPw();
  if (S.view === 'signin') return renderSignin();
  if (!['tasks', 'partners', 'progress'].every(k => S.loaded.has(k))) { $('#main').innerHTML = '<p class="empty">Loading…</p>'; return; }
  const ae = document.activeElement;
  if (S.view === S.shownView && ae && $('#main').contains(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) && !ae.readOnly) { S.dirty = true; return; } // don't wipe what someone is typing, unless they changed pages
  S.shownView = S.view;
  S.dirty = false;
  ({ home: renderHome, checklist: renderList, overview: renderOverview, activity: renderActivity, manage: renderManage })[S.view]();
}
function countdown() {
  const d = daysTo(S.cfg.date), name = `<span class="nw">${esc(S.cfg.name || 'A Day of Giving')}</span>`;
  if (d === null) return `<div class="count"><b>Date to be set</b>${name}</div>`;
  const txt = d > 1 ? d + ' days to go' : d === 1 ? 'Tomorrow' : d === 0 ? 'Today is the day' : 'Thank you';
  return `<div class="count"><b>${txt}</b>${name} · ${esc(fmt(S.cfg.date))}</div>`;
}
function renderHero() {
  const h = $('#hero');
  if (S.view !== 'checklist') {
    const pct = sum(S.partners);
    const title = { manage: 'Manage the portal', activity: 'Admin activity', overview: 'Campus readiness', signin: 'Sign in' }[S.view] || 'USU <span class="nw">A Day of Giving:</span> Partner Portal';
    const logo = S.view === 'home' ? '<img class="hlogo" src="images/aday-white.png" width="950" height="656" alt="A Day of Giving logo">' : '';
    h.innerHTML = `<div class="hero${S.view === 'home' ? ' home' : ''}"><div class="titlerow">${logo}<div><h1>${title}</h1><p>${S.partners.length} campus partner${S.partners.length === 1 ? '' : 's'} · ${S.tasks.length} task${S.tasks.length === 1 ? '' : 's'} each${S.view === 'home' ? ' · <a href="#contact" style="color:#fff">Contact the team</a>' : ''}</p></div></div><div>${countdown()}</div></div>
    <div class="overall"><div class="big">${pct}%<small>of all partner tasks complete</small></div><div class="meter"><i style="width:${pct}%"></i></div></div>
    <div class="phases cats">${catGroups(S.partners).map(g => { const cp = sum(g.ps); return `<div class="ph"><b>${esc(g.c)}</b>${g.ps.length} partners · ${cp}%<div class="meter"><i style="width:${cp}%"></i></div></div>`; }).join('')}</div>`;
    return;
  }
  const p = S.partners.find(x => x.id === S.pid);
  const pick = S.partners.length > 1 ? `<select id="pick" aria-label="Choose partner">${catGroups(S.partners).map(g => `<optgroup label="${esc(g.c)}">${g.ps.map(x => `<option value="${esc(x.id)}"${x.id === S.pid ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</optgroup>`).join('')}</select>` : '';
  if (!p) { h.innerHTML = `<div class="hero"><div><h1>Partner pages</h1><p>${pick ? 'Choose a partner to view.' : ''}</p>${pick}</div><div>${countdown()}</div></div>`; return; }
  const s = stats(p.id), groups = PHASES.map(n => ({ n, s: stats(p.id, S.tasks.filter(t => ph(t) === n)) })).filter(g => g.s.total);
  h.innerHTML = `<div class="hero"><div>${pick ? `<div style="margin-bottom:14px">${pick}</div>` : ''}<h1>${esc(p.name)}</h1><p>${esc(p.contact || '')}</p>
  <div class="big" style="margin-top:18px">${s.pct}%<small>ready</small></div><div class="meter"><i style="width:${s.pct}%"></i></div>
  <div style="color:#c9d6e4">${s.done} of ${s.total} tasks done${s.late ? ` · <b style="color:#ffb1a8">${s.late} past due</b>` : ''}</div></div>
  <div>${countdown()}</div></div>
  <div class="phases">${groups.map(g => `<div class="ph"><b>${esc(g.n)}</b>${g.s.done}/${g.s.total}<div class="meter"><i style="width:${g.s.pct}%"></i></div></div>`).join('')}</div>`;
}
function renderNewPw() {
  $('#main').innerHTML = `<section class="card panel"><h2>Create your password</h2><p>You signed in with a temporary password. Choose your own password to finish. You'll use it with <b>${esc(S.email)}</b> from now on.</p>
  <form id="fNewPw" class="form" style="grid-template-columns:minmax(0,1fr)"><input type="email" autocomplete="username" value="${esc(S.email)}" hidden><label>New password<input id="np1" type="password" required minlength="10" autocomplete="new-password" aria-describedby="npHelp"></label><label>Type it again<input id="np2" type="password" required minlength="10" autocomplete="new-password"></label>
  <p class="small" id="npHelp" style="margin:0">At least 10 characters. A short phrase you'll remember works well, like "Aggies give back 2027".</p><div><button class="pri">Save my password</button></div></form></section>`;
}
function renderSignin() {
  const m = $('#main');
  if (S.needEmail) {
    m.innerHTML = `<section class="card panel"><h2>Confirm your email</h2><p>Please enter the email address the sign-in link was sent to.</p><form id="fConfirm" class="form" style="grid-template-columns:minmax(0,1fr)"><label>Email<input id="cfEmail" type="email" required autocomplete="email"></label><div><button class="pri">Finish signing in</button></div></form></section>`;
    return;
  }
  m.innerHTML = S.linkSent
    ? `<section class="card panel"><h2>Check your email</h2><p>We sent a sign-in link to <b>${esc(S.linkSent)}</b>. Open it on this device to finish signing in. It can take a minute to arrive and often lands in <b>Junk Email</b>, from noreply@usu-day-of-giving-portal.firebaseapp.com. If it does, mark it "Not junk."</p><button data-act="resend">Use a different email</button></section>`
    : `<section class="card panel"><h2>Sign in</h2><p>Supervisors and partner admins sign in with their USU email and password. Everyone else can view campus progress without signing in.</p>
      <form id="fPw" class="form" style="grid-template-columns:minmax(0,1fr)"><label>USU email<input id="pwEmail" type="email" required autocomplete="username" placeholder="name@usu.edu"></label><label>Password<input id="pwPass" type="password" required autocomplete="current-password"></label><div><button class="pri">Sign in</button></div></form>
      <p class="small">First time? Use the temporary password the Annual Giving team sent you. You'll choose your own password right after. Forgot your password? Ask the team for a new temporary one.</p>
      <details class="altsign"><summary>Or get a one-time sign-in link by email</summary><p class="small">The email can take a minute and often lands in Junk.</p><form id="fSignin" class="form" style="grid-template-columns:minmax(0,1fr)"><label>USU email<input id="siEmail" type="email" required autocomplete="email" placeholder="name@usu.edu"></label><div><button class="pri">Email me a sign-in link</button></div></form></details></section>`;
}
function renderList() {
  const m = $('#main'), p = S.partners.find(x => x.id === S.pid);
  if (!p) { m.innerHTML = '<div class="empty"><h2>No partners yet</h2></div>'; return; }
  if (!S.tasks.length) { m.innerHTML = '<div class="empty"><h2>No tasks yet</h2><p>The Day of Giving team hasn\'t posted the checklist yet.</p></div>'; return; }
  const ed = canCheck(p.id), f = S.filter, ts = sorted().filter(t => { const d = !!rec(p.id, t.id).done; return f === 'all' || (f === 'done' ? d : !d); });
  const groups = [...PHASES, 'Other'].map(n => ({ n, ts: ts.filter(t => ph(t) === n) })).filter(g => g.ts.length);
  const msg = ed ? `You can check off tasks for ${esc(p.name)}. Checks and notes are shared with its admins and the supervisors, who can also see when you last visited.`
    : S.email ? `View only. Admins assigned to ${esc(p.name)} check off these tasks.` : `View only. Partner admins <button class="link" data-act="signin">sign in</button> to check off tasks.`;
  m.innerHTML = `<div class="bar"><div class="chips">${[['all', 'All'], ['todo', 'To do'], ['done', 'Done']].map(([v, l]) => `<button data-act="filter" data-v="${v}" aria-pressed="${f === v}">${l}</button>`).join('')}</div><span class="small">${msg}</span></div>
  ${groups.length ? groups.map(g => { const s = stats(p.id, S.tasks.filter(t => ph(t) === g.n)); return `<section class="group"><h2>${esc(g.n)}<span>${s.done} of ${s.total} done</span></h2>${g.ts.map(t => taskRow(p, t, ed)).join('')}</section>`; }).join('') : `<p class="empty">${f === 'done' ? 'Nothing checked off yet.' : 'Everything is done. Nicely handled.'}</p>`}`;
}
function taskRow(p, t, ed) {
  const r = rec(p.id, t.id), n = (S.notes[p.id] || {})[t.id] || {}, d = !!r.done, dd = daysTo(t.due), late = !d && dd !== null && dd < 0, k = p.id + '|' + t.id;
  const dueTxt = t.due ? (late ? 'Past due · ' : 'Due ') + fmt(t.due) : '';
  const tick = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" aria-hidden="true" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7"/></svg>';
  const head = `<div class="tt">${esc(t.title)}</div>${dueTxt ? `<span class="due${late ? ' late' : ''}">${esc(dueTxt)}</span>` : '<span></span>'}${t.detail ? `<div class="dt">${esc(t.detail)}</div>` : ''}`;
  if (!ed) return `<div class="task${d ? ' done' : ''}"><span class="chk ro" role="img" aria-label="${d ? 'Done' : 'Not done yet'}">${tick}</span>${head}${d || pageLink(t) ? `<div class="meta">${pageLink(t)}${d ? `<span>Completed ${esc(when(r.at))}</span>` : ''}</div>` : ''}</div>`;
  const url = linkFor(p, t), up = url ? `<a class="upl" href="${esc(url)}" target="_blank" rel="noopener">${esc(t.linkLabel || (TASK_LINKS[t.id] || {}).label || 'Open upload folder')} ↗</a>` : '';
  return `<div class="task${d ? ' done' : ''}"><button class="chk" data-act="toggle" data-t="${esc(t.id)}" aria-pressed="${d}" aria-label="${d ? 'Mark not done' : 'Mark done'}: ${esc(t.title)}">${tick}</button>${head}
  <div class="meta">${pageLink(t)}${up}${d ? `<span>Done by ${esc(n.by || 'a partner admin')}, ${esc(when(r.at))}</span>` : ''}${n.note && S.openNote !== k ? `<span>Note: ${esc(n.note)}</span>` : ''}<button data-act="note" data-t="${esc(t.id)}">${S.openNote === k ? 'Close note' : n.note ? 'Edit note' : 'Add note'}</button></div>
  ${S.openNote === k ? `<div class="note"><textarea id="note-box" data-t="${esc(t.id)}" aria-label="Note for ${esc(t.title)}" placeholder="Who's on it, links, what's left…">${esc(n.note || '')}</textarea></div>` : ''}${FORMS[t.id] ? taskForm(p, t) : ''}</div>`;
}
function renderHome() {
  const mine = myPartners();
  const cta = mine.length ? `<section class="card row" style="justify-content:space-between"><div><h2>${esc(mine[0].name)}</h2><p class="small" style="margin:4px 0 0">Your checklist is ${stats(mine[0].id).pct}% complete.</p></div><a class="upl" href="#checklist" data-act="openMine">Open my checklist</a></section>`
    : !S.email ? `<section class="card row" style="justify-content:space-between"><div><h2>Partner admin?</h2><p class="small" style="margin:4px 0 0">Sign in with your USU email to check off your partner's tasks.</p></div><button class="pri" data-act="signin">Sign in</button></section>` : '';
  const groups = catGroups(S.partners).map(g => `<section class="card"><h2 class="gh">${esc(g.c)}<span>${g.ps.length} partner${g.ps.length === 1 ? '' : 's'} · ${sum(g.ps)}% complete</span></h2><div class="grid">${g.ps.map(p => { const s = stats(p.id); return `<div class="pc"><div class="row" style="justify-content:space-between;flex-wrap:nowrap;align-items:start"><button class="link" data-act="open" data-p="${esc(p.id)}" style="text-align:left">${esc(p.name)}</button><span class="pct">${s.pct}%</span></div><div class="mini" style="margin-top:8px"><i style="width:${s.pct}%"></i></div></div>`; }).join('')}</div></section>`).join('');
  const cs = (S.contacts || []).filter(c => c && c.name);
  const contacts = `<section class="card" id="contact"><h2>Questions? Contact the Day of Giving team</h2><div class="grid" style="margin-top:14px">${cs.map(c => `<div class="pc"><b style="font-size:18px">${esc(c.name)}</b>${c.role ? `<div class="small">${esc(c.role)}</div>` : ''}${okEmail(c.email) ? `<div class="row" style="margin-top:8px"><a href="mailto:${esc(c.email)}">${esc(c.email)}</a><button class="cp" data-act="copy" data-v="${esc(c.email)}">Copy</button></div>` : ''}${c.phone ? `<div style="margin-top:4px">${esc(c.phone)}</div>` : ''}</div>`).join('') || '<p class="small">Contact details coming soon.</p>'}</div></section>`;
  $('#main').innerHTML = cta + (groups || '<p class="empty">No campus partners yet.</p>') + contacts;
}
function renderOverview() {
  if (!S.partners.length) { $('#main').innerHTML = '<div class="empty"><h2>No partners yet</h2><a href="#manage">Add partners under Manage</a></div>'; return; }
  $('#main').innerHTML = catGroups(S.partners).map(g => {
    const rows = g.ps.map(p => ({ p, s: stats(p.id) })).sort((a, b) => b.s.pct - a.s.pct || byName(a.p, b.p));
    return `<section class="card scroll"><h2 class="gh">${esc(g.c)}<span>${g.ps.length} partner${g.ps.length === 1 ? '' : 's'} · ${sum(g.ps)}% complete</span></h2><table class="stack"><thead><tr><th>Partner</th><th>Progress</th><th style="text-align:right">Done</th><th style="text-align:right">Past due</th><th>Admins</th><th>Last check-off</th></tr></thead><tbody>${rows.map(({ p, s }) => `<tr><td><button class="link" data-act="open" data-p="${esc(p.id)}">${esc(p.name)}</button><div class="small">${esc(p.contact || '')}</div></td><td><div class="mini"><i style="width:${s.pct}%"></i></div></td><td class="n">${s.pct}% · ${s.done}/${s.total}</td><td class="n" style="${s.late ? 'color:var(--red);font-weight:600' : ''}">${s.late}</td><td>${(S.admins[p.id] || []).length}</td><td>${s.last ? esc(when(s.last)) : '—'}</td></tr>`).join('')}</tbody></table></section>`;
  }).join('');
}
function renderActivity() {
  const who = {}; for (const p of S.partners) for (const e of (S.admins[p.id] || [])) (who[e] = who[e] || []).push(p);
  const actBy = {}; for (const a of Object.values(S.act)) if (a && a.email) actBy[a.email] = a;
  const since = ymd(new Date(Date.now() - 29 * 864e5));
  const rows = Object.entries(who).map(([e, ps]) => {
    const a = actBy[e] || {}; let checked = 0, lastAct = 0;
    for (const p of ps) for (const n of Object.values(S.notes[p.id] || {})) { if (!n) continue; if (n.by === e && n.done) checked++; if (n.by === e) lastAct = Math.max(lastAct, n.at || 0); if (n.noteBy === e) lastAct = Math.max(lastAct, n.noteAt || 0); }
    const last = Math.max(a.last || 0, lastAct), idle = last ? Math.floor((Date.now() - last) / 864e5) : null;
    const st = !last ? ['Not visited yet', 2] : idle >= 14 ? ['Inactive ' + idle + ' days', 1] : ['Active', 0];
    return { e, ps, a, checked, lastAct, days30: (a.days || []).filter(d => d >= since).length, st };
  }).sort((x, y) => y.st[1] - x.st[1] || x.e.localeCompare(y.e));
  const n = k => rows.filter(r => r.st[1] === k).length;
  $('#main').innerHTML = `<section class="card"><div class="grid">
    <div class="pc"><span class="pct">${rows.length}</span><div class="small">Admins assigned</div></div>
    <div class="pc"><span class="pct">${n(0)}</span><div class="small">Active in the last 14 days</div></div>
    <div class="pc"><span class="pct" style="${n(1) ? 'color:var(--red)' : ''}">${n(1)}</span><div class="small">Inactive 14+ days</div></div>
    <div class="pc"><span class="pct" style="${n(2) ? 'color:var(--red)' : ''}">${n(2)}</span><div class="small">Not visited yet</div></div></div>
    <p class="small" style="margin-bottom:0">A visit is counted when an assigned admin signs in or opens the portal, at most once every 30 minutes.</p></section>
  <section class="card scroll"><h2 class="gh">Assigned admins<span>Not visited and inactive admins are listed first</span></h2>${rows.length ? `<table class="stack"><thead><tr><th>Admin</th><th>Partner</th><th>Status</th><th>Last visit</th><th style="text-align:right">Visits</th><th style="text-align:right">Active days (30 d)</th><th style="text-align:right">Tasks checked</th><th>Last check-off or note</th></tr></thead><tbody>${rows.map(r => `<tr><td><b>${esc(r.e)}</b></td><td>${r.ps.map(p => esc(p.name)).join(', ')}</td><td style="font-weight:600;color:${r.st[1] ? 'var(--red)' : 'var(--ok)'}">${esc(r.st[0])}</td><td>${r.a.last ? esc(ago(r.a.last)) : '—'}</td><td class="n">${r.a.visits || 0}</td><td class="n">${r.days30}</td><td class="n">${r.checked}</td><td>${r.lastAct ? esc(ago(r.lastAct)) : '—'}</td></tr>`).join('')}</tbody></table>` : '<p class="small">No admins assigned yet. Assign them under Manage.</p>'}</section>`;
}
function renderManage() {
  const e = S.editTask ? S.tasks.find(t => t.id === S.editTask) || {} : {};
  const empty = !S.tasks.length && !S.partners.length;
  $('#main').innerHTML = `
  ${empty ? `<section class="card notice"><h2>Start with the existing data</h2><p>Import the 12 starter tasks, 38 campus partners, contacts and pending admin invite from the original portal.</p><button class="pri" data-act="import">Import starter data</button></section>` : ''}
  <section class="card"><h2>Supervisors</h2><p class="small">Supervisors can change everything here. Use <b>Temporary password</b> to set up someone's sign-in, or to reset a forgotten password. ${FOUNDERS.map(esc).join(' and ')} are always supervisors.</p>
    <div class="people-list">${supList().map(em => `<div class="prow"><span class="pill">${esc(em)}${FOUNDERS.includes(em) ? '' : `<button data-act="rmSup" data-v="${esc(em)}" aria-label="Remove supervisor ${esc(em)}">×</button>`}</span><button class="cp pwbtn" data-act="tempPw" data-v="${esc(em)}" aria-label="Temporary password for ${esc(em)}">${S.confirm === 'w' + em ? 'Click again to confirm' : 'Temporary password'}</button></div>`).join('')}</div>${pwPanel('sup')}
    <form id="fSup" class="row"><input type="email" id="supEmail" required placeholder="Add a supervisor by email" aria-label="Add a supervisor by email" style="flex:1 1 220px;width:auto"><button class="pri">Add supervisor</button></form></section>
  <section class="card"><h2>Event</h2><form id="fEvent" class="form" style="margin-top:14px"><label>Event name<input id="evName" value="${esc(S.cfg.name || 'A Day of Giving')}"></label><label>Event date<input id="evDate" type="date" value="${esc(S.cfg.date || '')}"></label><div class="full"><button class="pri">Save event</button></div></form></section>
  <section class="card"><h2>Contacts on the home page</h2><p class="small">Leave a row blank to hide it.</p><form id="fContacts">${[0, 1, 2].map(i => { const c = (S.contacts || [])[i] || {}; return `<div class="form" style="margin-bottom:14px"><label>Name<input id="cn${i}" maxlength="80" value="${esc(c.name || '')}"></label><label>Role<input id="cr${i}" maxlength="80" value="${esc(c.role || '')}"></label><label>Email<input id="ce${i}" type="email" maxlength="120" value="${esc(c.email || '')}"></label><label>Phone<input id="cp${i}" type="tel" maxlength="40" value="${esc(c.phone || '')}"></label></div>`; }).join('')}<button class="pri">Save contacts</button></form></section>
  <section class="card"><h2>${S.editTask ? 'Edit task' : 'Add a task'}</h2><p class="small">Every partner gets the same checklist.</p><form id="fTask" class="form">
  <label class="full">Task<input id="tTitle" required maxlength="140" value="${esc(e.title || '')}"></label>
  <label class="full">Details<textarea id="tDetail" maxlength="600">${esc(e.detail || '')}</textarea></label>
  <label>Phase<select id="tPhase">${PHASES.map(n => `<option${(e.phase || PHASES[0]) === n ? ' selected' : ''}>${n}</option>`).join('')}</select></label>
  <label>Due date<input id="tDue" type="date" value="${esc(e.due || '')}"></label>
  <label>Upload link (optional)<input id="tLink" type="url" placeholder="https://usu.app.box.com/f/…" value="${esc(e.link || '')}"></label>
  <label>Button text<input id="tLabel" maxlength="40" placeholder="Upload photos to Box" value="${esc(e.linkLabel || '')}"></label>
  <div class="full row"><button class="pri">${S.editTask ? 'Save changes' : 'Add task'}</button>${S.editTask ? '<button type="button" data-act="cancelTask">Cancel</button>' : ''}</div></form>
  <p class="small" style="margin-top:16px">Use the arrows to change the order tasks appear in on every partner's checklist. To move a task to a different phase, edit it and change its phase.</p>
  <div>${[...PHASES, 'Other'].map(n => { const g = sorted().filter(t => ph(t) === n); return g.length ? `<h3 style="margin:20px 0 4px">${esc(n)}</h3>` + g.map((t, i) => `<div class="li"><div class="row" style="flex-wrap:nowrap;gap:12px"><div class="mv"><button data-act="moveTask" data-t="${esc(t.id)}" data-v="-1" aria-label="Move ${esc(t.title)} up"${i ? '' : ' disabled'}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg></button><button data-act="moveTask" data-t="${esc(t.id)}" data-v="1" aria-label="Move ${esc(t.title)} down"${i < g.length - 1 ? '' : ' disabled'}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button></div><div><b>${esc(t.title)}</b><div class="small">${t.due ? 'Due ' + esc(fmt(t.due)) : 'No due date'}</div></div></div><div class="row"><button data-act="editTask" data-t="${esc(t.id)}">Edit</button><button class="dang" data-act="delTask" data-t="${esc(t.id)}">${S.confirm === 't' + t.id ? 'Confirm delete' : 'Delete'}</button></div></div>`).join('') : ''; }).join('') || '<p class="small">No tasks yet.</p>'}</div></section>
  <section class="card"><h2>Campus partners</h2><p class="small">Assign admins by their email. Only assigned admins (and supervisors) can check off a partner's tasks. Admin emails are visible only to supervisors.</p>
  <form id="fPartner" class="form"><label>Partner name<input id="pName" required maxlength="100" placeholder="College of Science"></label><label>Contact or note<input id="pContact" maxlength="140"></label><label>Category<select id="pCat">${CATS.map(c => `<option>${c}</option>`).join('')}</select></label><div class="full"><button class="pri">Add partner</button></div></form>
  <div style="margin-top:16px">${catGroups(S.partners).map(g => `<h3 style="margin:22px 0 4px">${esc(g.c)} (${g.ps.length})</h3>` + g.ps.map(p => `<div class="li" style="display:block"><div class="row" style="justify-content:space-between"><div><b>${esc(p.name)}</b><div class="small">${esc(p.contact || '')}</div></div><div class="row"><select class="pcat" data-p="${esc(p.id)}" aria-label="Category for ${esc(p.name)}" style="width:auto">${CATS.map(c => `<option${catOf(p) === c ? ' selected' : ''}>${c}</option>`).join('')}${catOf(p) === 'Other' ? '<option selected>Other</option>' : ''}</select><button class="dang" data-act="delPartner" data-p="${esc(p.id)}">${S.confirm === 'p' + p.id ? 'Confirm delete' : 'Delete'}</button></div></div>
    <div class="people-list">${(S.admins[p.id] || []).map(em => `<div class="prow"><span class="pill">${esc(em)}<button data-act="rmAdmin" data-p="${esc(p.id)}" data-v="${esc(em)}" aria-label="Remove admin ${esc(em)}">×</button></span><button class="cp pwbtn" data-act="tempPw" data-v="${esc(em)}" data-p="${esc(p.id)}" aria-label="Temporary password for ${esc(em)}">${S.confirm === 'w' + em ? 'Click again to confirm' : 'Temporary password'}</button></div>`).join('') || '<span class="small">No admins assigned yet.</span>'}</div>${pwPanel(p.id)}
    ${S.tasks.filter(t => okUrl(t.link)).map(t => `<label style="margin:8px 0">${esc(t.title)}: this partner's folder (optional)<input class="plink" type="url" data-p="${esc(p.id)}" data-t="${esc(t.id)}" placeholder="Uses the task's shared link" value="${esc((p.links || {})[t.id] || '')}"></label>`).join('')}
    <form class="inv row" data-p="${esc(p.id)}" style="margin-top:8px"><input type="email" required maxlength="120" placeholder="Assign an admin by email: name@usu.edu" aria-label="Assign an admin to ${esc(p.name)} by email" style="flex:1 1 220px;width:auto"><button class="pri">Assign &amp; draft invite</button></form>
    ${S.invite && S.invite.pid === p.id ? invitePanel() : ''}</div>`).join('')).join('') || '<p class="small">No partners yet.</p>'}</div></section>`;
}
async function makeTempPw(email, where) {
  try {
    const r = await fetch(ADMIN_API + '/temp-password', { method: 'POST', headers: { authorization: 'Bearer ' + await auth.currentUser.getIdToken(), 'content-type': 'application/json' }, body: JSON.stringify({ email }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { toast(j.error || 'Could not set a temporary password. Please try again.'); return; }
    S.tempPw = { email: j.email, password: j.password, where, created: j.created }; render();
  } catch (e) { console.error(e); toast('Could not reach the password service. Please try again.'); }
}
function pwMessage(t) { return `Hi,\n\nHere is your temporary password for the USU A Day of Giving Partner Portal:\n\n${t.password}\n\n1. Go to ${PORTAL}\n2. Click "Sign in" and enter ${t.email} and the temporary password.\n3. Choose your own password when asked. The temporary one stops working after that.\n\nThank you,\nThe Day of Giving team`; }
function pwPanel(where) {
  const t = S.tempPw; if (!t || t.where !== where) return '';
  return `<div class="card" style="margin:12px 0 0;background:var(--accbg)" role="status"><h3>Temporary password for ${esc(t.email)}</h3>
  <p class="pwshow"><code>${esc(t.password)}</code><button class="cp" data-act="copyPw" data-v="${esc(t.password)}">Copy password</button></p>
  <p class="small">${t.created ? 'Their account is ready.' : 'Their old password no longer works and they have been signed out.'} Send this only to them, in Outlook or Teams. It works until they choose their own password. It won't be shown again, but you can always make a new one.</p>
  <label>Message to send<textarea readonly rows="9" style="font-size:15px">${esc(pwMessage(t))}</textarea></label>
  <div class="row" style="margin-top:8px"><button data-act="copyPw" data-v="${esc(pwMessage(t))}">Copy message</button><button data-act="closePw">Done</button></div></div>`;
}
function inviteText(inv) {
  const p = S.partners.find(x => x.id === inv.pid) || {}, cs = (S.contacts || []).filter(c => c && c.name);
  const subject = `You're an admin for ${p.name} – USU A Day of Giving Partner Portal`;
  const body = `Hi,\n\nYou've been assigned as an admin for ${p.name} on the USU A Day of Giving Partner Portal. There you can check off your preparation tasks and upload photos and materials.\n\nTo get started:\n1. Open the portal: ${PORTAL}\n2. Click "Sign in" and enter this email address (${inv.email}) and the temporary password I'll send you in a separate message.\n3. Choose your own password when asked. Your list is under "My checklist."\n\n${cs.length ? 'Questions? Contact ' + cs.map(c => c.name + (okEmail(c.email) ? ' (' + c.email + ')' : '')).join(' or ') + '.\n\n' : ''}Thank you,\nThe Day of Giving team`;
  return { subject, body };
}
function invitePanel() {
  const inv = S.invite, { subject, body } = inviteText(inv), mail = `mailto:${inv.email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  return `<div class="card" style="margin:12px 0 0;background:var(--accbg)" role="status"><h3>Invite ready for ${esc(inv.email)}</h3><p class="small">They're assigned to this partner. Next, click <b>Temporary password</b> next to their email above and send them the password in a separate message.</p>
  <label>Message<textarea readonly rows="10" style="font-size:15px">${esc('Subject: ' + subject + '\n\n' + body)}</textarea></label>
  <div class="row" style="margin-top:8px"><a class="upl" href="${esc(mail)}">Open in email app</a><button data-act="copyInvite">Copy message</button><button data-act="closeInvite">Done</button></div></div>`;
}

// ---------- writes ----------
async function run(fn, okMsg) {
  try { await fn(); if (okMsg) toast(okMsg); return true; }
  catch (e) { console.error(e); toast(e && e.code === 'permission-denied' ? "You don't have permission to do that." : 'Could not save. Please try again.'); return false; }
}
async function toggle(tid) {
  const pid = S.pid; if (!canCheck(pid)) return;
  const done = !rec(pid, tid).done, at = Date.now(), b = writeBatch(db);
  b.set(doc(db, 'progress', pid), { items: { [tid]: { done, at } } }, { merge: true });
  b.set(doc(db, 'notes', pid), { items: { [tid]: { done, at, by: S.email } } }, { merge: true });
  await run(() => b.commit());
}
async function moveTask(tid, dir) {
  const t = S.tasks.find(x => x.id === tid); if (!t || !S.sup) return;
  const g = sorted().filter(x => ph(x) === ph(t)), i = g.findIndex(x => x.id === tid), j = i + dir;
  if (j < 0 || j >= g.length) return;
  [g[i], g[j]] = [g[j], g[i]];
  const b = writeBatch(db); g.forEach((x, k) => b.update(doc(db, 'tasks', x.id), { order: (k + 1) * 10 }));
  if (await run(() => b.commit())) requestAnimationFrame(() => { const sel = (d) => document.querySelector(`[data-act="moveTask"][data-t="${tid}"][data-v="${d}"]`); const el = sel(dir); (el && !el.disabled ? el : sel(-dir))?.focus(); });
}

// ---------- task forms: text boxes saved in the portal, exported as a Word document for Box ----------
const DOCX = 'https://cdn.jsdelivr.net/npm/docx@9.5.1/+esm';
const FORMS = {
  t02: {
    name: 'Funds to promote',
    intro: "List the one to three funds you'll promote. Include each fund's exact name and number so we can build your giving page.",
    fields: [1, 2, 3].flatMap(i => [
      { k: 'fund' + i, label: `Fund ${i} name`, req: i === 1 },
      { k: 'num' + i, label: `Fund ${i} number` },
      { k: 'why' + i, label: `Fund ${i}: what a gift does`, area: true, ph: 'Example: Every $50 helps a first-generation student buy textbooks.' }]).concat([{ k: 'notes', label: 'Anything else we should know', area: true }])
  },
  t03: {
    name: 'Giving goal',
    intro: 'Choose a donor goal (how many people give) or a dollar goal (how much is raised), agreed with your leadership.',
    fields: [
      { k: 'type', label: 'Goal type', req: true, opts: ['Donor goal (number of donors)', 'Dollar goal (amount raised)'] },
      { k: 'amount', label: 'Goal', req: true, ph: 'Example: 150 donors or $25,000' },
      { k: 'notes', label: 'How you chose this goal, or who approved it', area: true }]
  },
  t04: {
    name: 'Matches and challenge gifts',
    intro: 'Tell us about any donor match or challenge gift for your area. A match doubles gifts up to an amount; a challenge unlocks a gift when a goal is reached.',
    fields: [
      { k: 'kind', label: 'Do you have one?', req: true, opts: ['Yes, a match', 'Yes, a challenge', 'Yes, both', 'Still working on it', 'No'] },
      { k: 'donor', label: 'Donor or source', ph: 'Example: The Smith Family' },
      { k: 'amount', label: 'Amount', ph: 'Example: $10,000' },
      { k: 'fund', label: 'Fund it supports', ph: 'Fund name or number' },
      { k: 'terms', label: 'How it works', area: true, ph: 'Example: Doubles every gift up to $10,000, or unlocks $5,000 when 50 donors give' },
      { k: 'timing', label: 'When it runs', ph: 'Example: All day, or 6 to 9 p.m. only' },
      { k: 'wording', label: 'Approved wording and how the donor wants to be recognized', area: true },
      { k: 'more', label: 'Additional matches or challenges', area: true }]
  }
};
const fkey = (pid, tid, k) => pid + '|' + tid + '|' + k;
const fval = (pid, tid, k) => S.draft[fkey(pid, tid, k)] ?? ((S.forms[pid] || {})[tid] || {})[k] ?? '';
const boxFor = p => { const t6 = S.tasks.find(t => t.id === 't06'); return okUrl((p.links || {}).t06) ? p.links.t06.trim() : t6 && okUrl(t6.link) ? t6.link.trim() : ''; };
function taskForm(p, t) {
  const F = FORMS[t.id], saved = (S.forms[p.id] || {})[t.id] || {}, box = boxFor(p), open = S.openForm === p.id + '|' + t.id;
  const field = f => { const n = fkey(p.id, t.id, f.k), v = esc(fval(p.id, t.id, f.k)), lab = esc(f.label) + (f.req ? ' *' : '');
    if (f.opts) return `<label>${lab}<select name="${esc(n)}" data-draft><option value="">Choose one</option>${f.opts.map(o => `<option${fval(p.id, t.id, f.k) === o ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select></label>`;
    return f.area ? `<label class="full">${lab}<textarea name="${esc(n)}" data-draft maxlength="1000" rows="2"${f.ph ? ` placeholder="${esc(f.ph)}"` : ''}>${v}</textarea></label>`
      : `<label>${lab}<input name="${esc(n)}" data-draft maxlength="200" value="${v}"${f.ph ? ` placeholder="${esc(f.ph)}"` : ''}></label>`; };
  return `<div class="tform"><button type="button" class="tftoggle" data-act="formToggle" data-t="${esc(t.id)}" aria-expanded="${open}">${open ? 'Hide' : 'Fill in'} ${esc(F.name.toLowerCase())}${saved.savedAt ? ` <span class="small">· saved ${esc(when(saved.savedAt))}</span>` : ''}</button>
  ${open ? `<form class="form tfform" data-t="${esc(t.id)}"><p class="full small" style="margin:0">${esc(F.intro)}</p>${F.fields.map(field).join('')}
  <div class="full row"><button class="pri">Save answers</button><button type="button" data-act="formDocx" data-t="${esc(t.id)}">Download as Word document</button>${box ? `<a class="upl" href="${esc(box)}" target="_blank" rel="noopener">Open our Box folder ↗</a>` : ''}</div>
  <p class="full small" style="margin:0">Save keeps your answers in the portal. To send them to the Day of Giving team, download the Word document and drag it into your Box folder.</p></form>` : ''}</div>`;
}
async function saveForm(pid, tid) {
  const F = FORMS[tid], o = {}; for (const f of F.fields) o[f.k] = String(fval(pid, tid, f.k)).trim();
  const miss = F.fields.find(f => f.req && !o[f.k]); if (miss) { toast('Please fill in ' + miss.label); return false; }
  const ok = await run(() => setDoc(doc(db, 'notes', pid), { forms: { [tid]: { ...o, savedAt: Date.now(), savedBy: S.email } } }, { merge: true }), 'Answers saved');
  if (ok) for (const f of F.fields) delete S.draft[fkey(pid, tid, f.k)];
  return ok;
}
async function downloadDocx(pid, tid) {
  const F = FORMS[tid], p = S.partners.find(x => x.id === pid) || {};
  try {
    const { Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell, WidthType } = await import(DOCX);
    const cell = (text, bold) => new TableCell({ width: { size: bold ? 35 : 65, type: WidthType.PERCENTAGE }, children: String(text || '').split('\n').map(l => new Paragraph({ children: [new TextRun({ text: l || ' ', bold })] })) });
    const rows = F.fields.map(f => new TableRow({ children: [cell(f.label, true), cell(fval(pid, tid, f.k) || '—')] }));
    const d = new Document({ creator: 'USU A Day of Giving Partner Portal', title: `${p.name} – ${F.name}`, sections: [{ children: [
      new Paragraph({ text: `${p.name}: ${F.name}`, heading: HeadingLevel.HEADING_1 }),
      new Paragraph({ children: [new TextRun({ text: `USU A Day of Giving · Prepared ${new Date().toLocaleDateString()}${S.email ? ' by ' + S.email : ''}`, italics: true })] }),
      new Paragraph({ text: '' }), new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows })] }] });
    const blob = await Packer.toBlob(d), a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `${String(p.name || 'Partner').replace(/[\\/:*?"<>|]/g, '')} - ${F.name}.docx`; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('Word document downloaded. Drag it into your Box folder.');
  } catch (e) { console.error(e); toast('Could not create the Word document. Please try again.'); }
}
async function logVisit() {
  if (S.logged || !S.uid || S.sup || !S.myPids.length) return; S.logged = true;
  try {
    const ref = doc(db, 'activity', S.uid), s = await getDoc(ref), cur = s.exists() ? s.data() : {}, now = Date.now();
    if (cur.last && now - cur.last < 30 * 60e3) return;
    await setDoc(ref, { email: S.email, first: cur.first || now, last: now, visits: (cur.visits || 0) + 1, days: [...new Set([...(cur.days || []), ymd(new Date())])].slice(-120) });
  } catch (e) { console.error(e); }
}
async function importSeed() {
  const seed = await (await fetch('seed.json', { cache: 'no-store' })).json(), b = writeBatch(db);
  for (const t of seed.tasks) { const { id, ...d } = t; b.set(doc(db, 'tasks', id), d); }
  for (const p of seed.partners) { const { id, ...d } = p; b.set(doc(db, 'partners', id), d); }
  for (const [pid, emails] of Object.entries(seed.partnerAdmins || {})) b.set(doc(db, 'partnerAdmins', pid), { emails });
  for (const [k, v] of Object.entries(seed.config || {})) b.set(doc(db, 'config', k), v);
  await run(() => b.commit(), 'Starter data imported');
}
const nid = p => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// ---------- events ----------
document.addEventListener('click', async ev => {
  const b = ev.target.closest('[data-act]'); if (!b) return; const a = b.dataset.act, t = b.dataset.t, pid = b.dataset.p, v = b.dataset.v;
  if (a !== 'tempPw' && a !== 'delTask' && a !== 'delPartner') S.confirm = null;
  if (a === 'skip') { $('#main').focus(); $('#main').scrollIntoView(); }
  else if (a === 'signin') { S.linkSent = null; location.hash = 'signin'; }
  else if (a === 'resend') { S.linkSent = null; render(); }
  else if (a === 'signout') { await signOut(auth); toast('Signed out'); location.hash = 'home'; }
  else if (a === 'copy') { try { await navigator.clipboard.writeText(v); toast('Email address copied'); } catch (e) { toast('Copy not available; select the address instead'); } }
  else if (a === 'filter') { S.filter = v; render(); }
  else if (a === 'toggle') await toggle(t);
  else if (a === 'note') { const k = S.pid + '|' + t; S.openNote = S.openNote === k ? null : k; render(); if (S.openNote) $('#note-box')?.focus(); }
  else if (a === 'open') { S.pid = pid; S.openNote = null; location.hash = 'checklist'; render(); }
  else if (a === 'openMine') { S.pid = S.myPids[0]; }
  else if (a === 'import') { b.disabled = true; await importSeed(); }
  else if (a === 'moveTask') await moveTask(t, Number(v));
  else if (a === 'formToggle') { const k = S.pid + '|' + t; S.openForm = S.openForm === k ? null : k; render(); }
  else if (a === 'formDocx') await downloadDocx(S.pid, t);
  else if (a === 'tempPw') { if (S.confirm !== 'w' + v) { S.confirm = 'w' + v; render(); return; } S.confirm = null; await makeTempPw(v, b.dataset.p || 'sup'); }
  else if (a === 'copyPw') { try { await navigator.clipboard.writeText(v); toast('Copied'); } catch (e) { toast('Copy not available; select the text instead'); } }
  else if (a === 'closePw') { S.tempPw = null; render(); }
  else if (a === 'editTask') { S.editTask = t; render(); $('#tTitle').focus(); }
  else if (a === 'cancelTask') { S.editTask = null; render(); }
  else if (a === 'delTask') { if (S.confirm !== 't' + t) { S.confirm = 't' + t; render(); return; } S.confirm = null; await run(() => deleteDoc(doc(db, 'tasks', t)), 'Task deleted'); }
  else if (a === 'delPartner') { if (S.confirm !== 'p' + pid) { S.confirm = 'p' + pid; render(); return; } S.confirm = null; await run(() => deleteDoc(doc(db, 'partners', pid)), 'Partner deleted'); }
  else if (a === 'rmAdmin') await run(() => setDoc(doc(db, 'partnerAdmins', pid), { emails: arrayRemove(v) }, { merge: true }), 'Admin removed');
  else if (a === 'rmSup') await run(() => setDoc(doc(db, 'config', 'roles'), { supervisors: arrayRemove(v) }, { merge: true }), 'Supervisor removed');
  else if (a === 'copyInvite') { const { subject, body } = inviteText(S.invite); try { await navigator.clipboard.writeText('Subject: ' + subject + '\n\n' + body); toast('Invite copied'); } catch (e) { toast('Copy not available; select the message text instead'); } }
  else if (a === 'closeInvite') { S.invite = null; render(); }
});
document.addEventListener('input', ev => { const el = ev.target; if (el.hasAttribute && el.hasAttribute('data-draft')) S.draft[el.name] = el.value; });
document.addEventListener('focusout', async ev => {
  if (S.dirty) setTimeout(() => { if (S.dirty) render(); }, 300);
  const el = ev.target; if (el.id !== 'note-box') return;
  const tid = el.dataset.t, pid = S.pid, cur = ((S.notes[pid] || {})[tid] || {}).note || '', v = el.value.trim();
  if (v === cur || !canCheck(pid)) return;
  await run(() => setDoc(doc(db, 'notes', pid), { items: { [tid]: { note: v, noteAt: Date.now(), noteBy: S.email } } }, { merge: true }), 'Note saved');
});
document.addEventListener('change', async ev => {
  const el = ev.target;
  if (el.id === 'pick') { S.pid = el.value; try { localStorage.setItem('dog-pid', S.pid); } catch (e) { } S.openNote = null; render(); return; }
  if (el.classList.contains('pcat')) { await run(() => updateDoc(doc(db, 'partners', el.dataset.p), { category: el.value }), 'Moved to ' + el.value); return; }
  if (el.classList.contains('plink')) { const v = el.value.trim(); if (v && !okUrl(v)) { toast('Folder link must start with https://'); return; } await run(() => updateDoc(doc(db, 'partners', el.dataset.p), { ['links.' + el.dataset.t]: v }), 'Folder link saved'); }
});
document.addEventListener('submit', async ev => {
  ev.preventDefault(); const f = ev.target;
  if (f.id === 'fSignin') {
    const em = $('#siEmail').value.trim().toLowerCase(); if (!okEmail(em)) { toast('Please enter a valid email address'); return; }
    try { await sendSignInLinkToEmail(auth, em, { url: PORTAL, handleCodeInApp: true }); try { localStorage.setItem('dog-signin-email', em); } catch (e) { } S.linkSent = em; render(); }
    catch (e) { console.error(e); toast('Could not send the sign-in link. Please try again in a minute.'); }
    return;
  }
  if (f.id === 'fPw') {
    const em = $('#pwEmail').value.trim().toLowerCase(), pw = $('#pwPass').value; if (!okEmail(em) || !pw) { toast('Please enter your email and password'); return; }
    const btn = f.querySelector('button'); btn.disabled = true;
    try { await signInWithEmailAndPassword(auth, em, pw); toast('Signed in'); location.hash = 'home'; }
    catch (e) { console.error(e); btn.disabled = false; toast(e.code === 'auth/too-many-requests' ? 'Too many tries. Please wait a few minutes and try again.' : "That email and password don't match. If you've forgotten your password, ask the Annual Giving team for a new temporary one."); }
    return;
  }
  if (f.id === 'fNewPw') {
    const a = $('#np1').value, b = $('#np2').value;
    if (a.length < 10) { toast('Please use at least 10 characters'); return; } if (a !== b) { toast("The two passwords don't match"); return; } if (/^Aggie-[A-Z0-9]{4}-/.test(a)) { toast('Please choose a new password, not the temporary one'); return; }
    const btn = f.querySelector('button.pri'); btn.disabled = true;
    try { await updatePassword(auth.currentUser, a); await deleteDoc(doc(db, 'tempPw', S.email)); S.mustChange = false; toast('Password saved. You are all set.'); location.hash = 'home'; render(); }
    catch (e) { console.error(e); btn.disabled = false; toast(e.code === 'auth/requires-recent-login' ? 'Please sign out, sign in again with your temporary password, and then choose your password.' : e.code === 'auth/weak-password' ? 'Please choose a longer password.' : 'Could not save your password. Please try again.'); }
    return;
  }
  if (f.id === 'fConfirm') { await finishSignIn($('#cfEmail').value.trim().toLowerCase()); return; }
  if (f.classList.contains('inv')) {
    const pid = f.dataset.p, em = f.querySelector('input').value.trim().toLowerCase(); if (!okEmail(em)) { toast('Please enter a valid email address'); return; }
    if (await run(() => setDoc(doc(db, 'partnerAdmins', pid), { emails: arrayUnion(em) }, { merge: true }))) { S.invite = { pid, email: em }; f.reset(); render(); }
    return;
  }
  if (f.classList.contains('tfform')) { const btn = f.querySelector('button.pri'); btn.disabled = true; await saveForm(S.pid, f.dataset.t); btn.disabled = false; return; }
  if (f.id === 'fSup') { const em = $('#supEmail').value.trim().toLowerCase(); if (!okEmail(em)) { toast('Please enter a valid email address'); return; } if (await run(() => setDoc(doc(db, 'config', 'roles'), { supervisors: arrayUnion(em) }, { merge: true }), 'Supervisor added')) f.reset(); }
  if (f.id === 'fContacts') {
    const list = [0, 1, 2].map(i => ({ name: $('#cn' + i).value.trim(), role: $('#cr' + i).value.trim(), email: $('#ce' + i).value.trim(), phone: $('#cp' + i).value.trim() })).filter(c => c.name);
    if (list.some(c => c.email && !okEmail(c.email))) { toast('Please check the email addresses'); return; }
    await run(() => setDoc(doc(db, 'config', 'contacts'), { list }), 'Contacts saved');
  }
  if (f.id === 'fEvent') await run(() => setDoc(doc(db, 'config', 'event'), { name: $('#evName').value.trim() || 'A Day of Giving', date: $('#evDate').value }), 'Event saved');
  if (f.id === 'fTask') {
    const id = S.editTask || nid('t'), d = { title: $('#tTitle').value.trim(), detail: $('#tDetail').value.trim(), phase: $('#tPhase').value, due: $('#tDue').value, link: $('#tLink').value.trim(), linkLabel: $('#tLabel').value.trim() };
    const prev = S.tasks.find(t => t.id === S.editTask), peers = S.tasks.filter(t => ph(t) === ph(d) && t.id !== id);
    d.order = prev && ph(prev) === ph(d) && typeof prev.order === 'number' ? prev.order : Math.max(0, ...peers.map(ord)) + 10;
    if (!d.title) return; if (d.link && !okUrl(d.link)) { toast('Upload link must start with https://'); return; }
    if (await run(() => setDoc(doc(db, 'tasks', id), d), S.editTask ? 'Task updated' : 'Task added')) { S.editTask = null; render(); }
  }
  if (f.id === 'fPartner') { const d = { name: $('#pName').value.trim(), contact: $('#pContact').value.trim(), category: $('#pCat').value, links: {} }; if (!d.name) return; if (await run(() => setDoc(doc(db, 'partners', nid('p')), d), 'Partner added')) f.reset(); }
});

// ---------- data subscriptions ----------
const docsOf = s => s.docs.map(d => ({ id: d.id, ...d.data() }));
const loaded = k => { S.loaded.add(k); pickPartner(); render(); };
const failed = e => { console.error(e); toast('Lost connection to the portal data. Please reload.'); };
onSnapshot(collection(db, 'tasks'), s => { S.tasks = docsOf(s); if (S.editTask && !S.tasks.some(t => t.id === S.editTask)) S.editTask = null; loaded('tasks'); }, failed);
onSnapshot(collection(db, 'partners'), s => { S.partners = docsOf(s); loaded('partners'); }, failed);
onSnapshot(collection(db, 'progress'), s => { const o = {}; s.docs.forEach(d => { o[d.id] = d.data().items || {}; }); S.prog = o; loaded('progress'); }, failed);
onSnapshot(doc(db, 'config', 'event'), s => { S.cfg = s.exists() ? s.data() : {}; render(); }, failed);
onSnapshot(doc(db, 'config', 'contacts'), s => { S.contacts = s.exists() ? (s.data().list || []) : []; render(); }, failed);
onSnapshot(doc(db, 'config', 'roles'), s => { S.roles = s.exists() ? s.data() : { supervisors: [] }; S.rolesLoaded = true; setupScoped(); }, failed);

// Subscriptions that depend on who is signed in.
let scoped = [];
function setupScoped() {
  if (!S.rolesLoaded || S.authKnown !== true) return;
  S.sup = !!S.email && supList().includes(S.email);
  const scope = !S.email ? 'public' : S.sup ? 'sup:' + S.email : 'user:' + S.email;
  if (scope === S.scope) { render(); return; }
  S.scope = scope; scoped.forEach(u => u()); scoped = []; S.admins = {}; S.notes = {}; S.forms = {}; S.act = {}; S.myPids = []; S.logged = false;
  if (S.sup) {
    scoped.push(onSnapshot(collection(db, 'partnerAdmins'), s => { const o = {}; s.docs.forEach(d => { o[d.id] = (d.data().emails || []).map(x => String(x).toLowerCase()); }); S.admins = o; render(); }, failed));
    scoped.push(onSnapshot(collection(db, 'notes'), s => { const o = {}, f = {}; s.docs.forEach(d => { o[d.id] = d.data().items || {}; f[d.id] = d.data().forms || {}; }); S.notes = o; S.forms = f; render(); }, failed));
    scoped.push(onSnapshot(collection(db, 'activity'), s => { const o = {}; s.docs.forEach(d => { o[d.id] = d.data(); }); S.act = o; render(); }, failed));
  } else if (S.email) {
    const noteSubs = {};
    scoped.push(onSnapshot(query(collection(db, 'partnerAdmins'), where('emails', 'array-contains', S.email)), s => {
      S.myPids = s.docs.map(d => d.id);
      for (const pid of S.myPids) if (!noteSubs[pid]) { noteSubs[pid] = onSnapshot(doc(db, 'notes', pid), n => { S.notes[pid] = n.exists() ? (n.data().items || {}) : {}; S.forms[pid] = n.exists() ? (n.data().forms || {}) : {}; render(); }, failed); scoped.push(noteSubs[pid]); }
      S.pid = S.myPids.includes(S.pid) ? S.pid : (S.myPids[0] || S.pid); render(); logVisit();
    }, failed));
  }
  render();
}
function pickPartner() {
  if (S.pid && S.partners.some(p => p.id === S.pid)) return;
  let saved = null; try { saved = localStorage.getItem('dog-pid'); } catch (e) { }
  S.pid = (S.partners.find(p => p.id === S.myPids[0]) || S.partners.find(p => p.id === saved) || [...S.partners].sort(byName)[0] || {}).id || null;
}

// ---------- auth ----------
async function finishSignIn(email) {
  try { await signInWithEmailLink(auth, email, location.href); try { localStorage.removeItem('dog-signin-email'); } catch (e) { } S.needEmail = false; history.replaceState(null, '', PORTAL + '#home'); route(); toast('Signed in'); }
  catch (e) { console.error(e); S.needEmail = false; history.replaceState(null, '', PORTAL + '#signin'); route(); toast('That sign-in link has expired or was already used. Please request a new one.'); }
}
if (isSignInWithEmailLink(auth, location.href)) {
  let em = null; try { em = localStorage.getItem('dog-signin-email'); } catch (e) { }
  if (em) finishSignIn(em); else { S.needEmail = true; S.view = 'signin'; }
}
onAuthStateChanged(auth, u => {
  S.email = u && u.emailVerified ? String(u.email).toLowerCase() : null; S.uid = u ? u.uid : null; S.authKnown = true; S.mustChange = false;
  if (S.email) getDoc(doc(db, 'tempPw', S.email)).then(d => { S.mustChange = d.exists(); render(); }).catch(() => { });
  setupScoped();
});

function route() {
  if (S.needEmail) { S.view = 'signin'; render(); return; }
  const h = (location.hash || '#home').slice(1), toC = h === 'contact';
  S.view = toC ? 'home' : h; S.confirm = null; render(); if (toC) document.getElementById('contact')?.scrollIntoView();
}
window.addEventListener('hashchange', route);
route();
