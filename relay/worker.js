/* ============================================================================
   TABLE TOP GOLF: course and design relay (a Cloudflare Worker)
   Friends send course and design changes from the game's website. This relay holds the owner's GitHub token,
   so friends never see it, and turns each change into a pull request on GitHub for the owner to approve.
   An approved change is put into the game by the repository's "Apply submissions" action.

   Settings (Cloudflare dashboard > the worker > Settings > Variables and secrets):
     GITHUB_TOKEN   secret: a fine-grained GitHub token for this one repository, with
                    Contents: Read and write, and Pull requests: Read and write
     COURSE_CODE    secret: the code you give friends; their changes wait for your approval
     TRUSTED_CODE   secret, optional: a second code; changes sent with it go straight into the game
     REPO           text: owner/name of the repository, e.g. HollaMcphearson/TableTopGolf
     ADMIN_CODE     secret: your own code for the account admin screen (8 characters or more). Tell nobody.
   Bindings (Settings > Bindings), for player accounts, round stats and records (24 Dec 2026):
     TTG_KV         KV namespace: player accounts, finished rounds, hole records and career stats
   ============================================================================ */
const API = 'https://api.github.com';
const PATH_OK = /^courses\/(img|src-img)\/[A-Za-z0-9._-]{1,80}\.png$/;
const MAX_BLOB = 12 * 1024 * 1024;       // base64 characters in one picture
const MAX_FILES = 80;

export default {
  async fetch(req, env) {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-TTG-Code, X-TTG-Admin', 'Access-Control-Max-Age': '86400' };
    const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/') return out({ ok: true, what: 'Table Top Golf relay', repo: env.REPO || '' });
    if (url.pathname.startsWith('/acct') || url.pathname.startsWith('/stats') || url.pathname.startsWith('/admin') || url.pathname === '/round') {   // accounts and stats: no course code needed
      if (!env.TTG_KV) return out({ error: 'Accounts are not switched on yet: the relay needs its TTG_KV database (Cloudflare > the worker > Bindings).' }, 501);
      try { return await stats(req, env, url, out) } catch (e) { return out({ error: 'The relay had a problem: ' + (e && e.message || e) }, 500) }
    }
    if (req.method !== 'POST') return out({ error: 'Not found' }, 404);
    if (!env.GITHUB_TOKEN || !env.COURSE_CODE || !/^[\w.-]+\/[\w.-]+$/.test(env.REPO || '')) return out({ error: 'The relay is not set up yet: it needs GITHUB_TOKEN, COURSE_CODE and REPO.' }, 500);
    const code = req.headers.get('X-TTG-Code') || '';
    const trusted = !!env.TRUSTED_CODE && same(code, env.TRUSTED_CODE);
    if (!trusted && !same(code, env.COURSE_CODE)) return out({ error: 'That code is not right. Ask the course owner for the code.' }, 403);
    const gh = (p, o = {}) => fetch(API + '/repos/' + env.REPO + p, { ...o, headers: { 'Authorization': 'Bearer ' + env.GITHUB_TOKEN, 'Accept': 'application/vnd.github+json', 'User-Agent': 'ttg-relay', 'X-GitHub-Api-Version': '2022-11-28', ...(o.body ? { 'Content-Type': 'application/json' } : {}) } });
    try {
      if (url.pathname === '/check') return out({ ok: true, trusted });
      if (url.pathname === '/blob') {   // one picture, sent as base64 text; stored on GitHub, answered with its id
        const b64 = await req.text();
        if (!b64 || b64.length > MAX_BLOB || !/^[A-Za-z0-9+/=\s]+$/.test(b64.slice(0, 200))) return out({ error: 'That picture could not be read.' }, 400);
        const r = await gh('/git/blobs', { method: 'POST', body: '{"encoding":"base64","content":"' + b64.replace(/\s/g, '') + '"}' });
        const j = await r.json(); if (!r.ok) return out({ error: 'GitHub refused the picture: ' + (j.message || r.status) }, 502);
        return out({ sha: j.sha });
      }
      if (url.pathname === '/submit') {
        const m = await req.json();
        const kind = m.kind === 'layout' ? 'layout' : m.kind === 'course' ? 'course' : null; if (!kind) return out({ error: 'Unknown change.' }, 400);
        const who = clean(m.who, 30) || 'A friend', note = clean(m.note, 400), title = clean(m.title, 80) || (kind === 'layout' ? 'Design' : 'Course');
        const files = Array.isArray(m.files) ? m.files : []; if (files.length > MAX_FILES) return out({ error: 'Too many pictures in one change.' }, 400);
        for (const f of files) if (!f || !PATH_OK.test(f.path || '') || !/^[0-9a-f]{40}$/.test(f.sha || '')) return out({ error: 'A picture had a bad name.' }, 400);
        const sub = m.submission; if (!sub || typeof sub !== 'object') return out({ error: 'Nothing to send.' }, 400);
        const id = (kind + '-' + slug(title) + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)).slice(0, 90), branch = 'submit/' + id;
        const record = { id, kind, who, note, at: new Date().toISOString(), ...(kind === 'course' ? { course: sub.course } : { layout: sub.layout }) };
        const json = JSON.stringify(record); if (json.length > 3e6) return out({ error: 'That change is too big to send in one go.' }, 400);
        // a new branch off main with the pictures and the submission file
        const ref = await (await gh('/git/ref/heads/main')).json(); if (!ref.object) return out({ error: 'Could not read the game on GitHub.' }, 502);
        const base = await (await gh('/git/commits/' + ref.object.sha)).json();
        const sb = await (await gh('/git/blobs', { method: 'POST', body: JSON.stringify({ encoding: 'utf-8', content: json }) })).json();
        const tree = await (await gh('/git/trees', { method: 'POST', body: JSON.stringify({ base_tree: base.tree.sha, tree: [{ path: 'submissions/' + id + '.json', mode: '100644', type: 'blob', sha: sb.sha }, ...files.map(f => ({ path: f.path, mode: '100644', type: 'blob', sha: f.sha }))] }) })).json();
        if (!tree.sha) return out({ error: 'GitHub refused the change: ' + (tree.message || '') }, 502);
        const cm = await (await gh('/git/commits', { method: 'POST', body: JSON.stringify({ message: title + ' from ' + who, tree: tree.sha, parents: [ref.object.sha] }) })).json();
        const br = await gh('/git/refs', { method: 'POST', body: JSON.stringify({ ref: 'refs/heads/' + branch, sha: cm.sha }) }); if (!br.ok) return out({ error: 'GitHub refused the change.' }, 502);
        const site = typeof m.site === 'string' && /^https:\/\/[\w.-]+\.github\.io\/[\w.\-\/]*$/.test(m.site) ? m.site : '';
        const pv = site ? site + (site.endsWith('/') ? '' : '/') + '?preview=' + encodeURIComponent(branch) : '';
        const body = [(kind === 'layout' ? '🎨 **' : '⛳ **') + title + '** from **' + who + '**', note ? '> ' + note.replace(/\n/g, '\n> ') : '', pv ? '👀 **Try it first:** [open the game with this change](' + pv + ') (nothing is saved until you merge)' : '', '✅ To put it in the game, press **Merge pull request**. ❌ To turn it down, press **Close pull request**.', kind === 'course' ? summary(sub.course) : 'Skin: ' + clean(sub.layout && sub.layout.skin, 10)].filter(Boolean).join('\n\n');
        const pr = await (await gh('/pulls', { method: 'POST', body: JSON.stringify({ title: (kind === 'layout' ? 'Design: ' : 'Course: ') + title + ' (from ' + who + ')', head: branch, base: 'main', body }) })).json();
        if (!pr.number) return out({ error: 'GitHub refused the change: ' + (pr.message || '') }, 502);
        if (trusted) {   // the trusted code goes straight in
          const mg = await gh('/pulls/' + pr.number + '/merge', { method: 'PUT', body: JSON.stringify({ merge_method: 'squash' }) });
          if (mg.ok) { await gh('/git/refs/heads/' + branch, { method: 'DELETE' }); return out({ ok: true, merged: true, pr: pr.html_url }) }
        }
        return out({ ok: true, merged: false, pr: pr.html_url, preview: pv });
      }
      return out({ error: 'Not found' }, 404);
    } catch (e) { return out({ error: 'The relay had a problem: ' + (e && e.message || e) }, 500) }
  }
};
function same(a, b) { a = String(a); b = String(b); let d = a.length ^ b.length; for (let i = 0; i < Math.max(a.length, b.length); i++)d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0); return d === 0 }
function clean(s, n) { return String(s == null ? '' : s).replace(/[<>`\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, n) }
function slug(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'change' }
function summary(c) { try { const e = c.entry || {}, n = Object.keys(e.holes || {}).map(k => +k + 1); return c.remove ? 'Puts the game back to its own version of this course.' : (e.idx == null ? 'A new 9-hole course.' : 'Changes hole' + (n.length > 1 ? 's ' : ' ') + n.join(', ') + '.') } catch (x) { return '' } }

/* ============================================================================
   Player accounts, rounds, records and account admin (24 Dec 2026). Everything lives in the TTG_KV database:
     a:<key>        account: { name, key, salt, ph (PIN hash), av, col, at, seen, dev, off, note, gen }
                    key = the name in lower case, letters and digits only
     t:<token>      a sign-in on a device -> "key|gen" (raising gen signs the account out everywhere)
     f:<key>        wrong-PIN count (expires after 15 minutes)
     af:<address>   wrong admin-code count (expires after 15 minutes)
     idx            list of accounts: [{ key, name, av, col }]
     rlog           every finished round, oldest first: the source that stats and records are rebuilt from
     st:<key>       career stats for one player
     rec:<course>   records for one course: best 5 scores on each hole, best 10 rounds
     cfg            { devLock, signup }
     alog           what the admin did, newest first
   ============================================================================ */
const nkey = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20);
const cname = s => String(s || '').replace(/[<>&"'`\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 14);
const ckey = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'course';
const rhex = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
async function phash(salt, pin) { const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('ttg|' + salt + '|' + pin)); return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('') }
const okPin = p => /^\d{4}$/.test(String(p || ''));
const okAv = v => Number.isInteger(v) && v >= 0 && v < 100;
const okCol = c => typeof c == 'string' && /^#[0-9a-f]{6}$/i.test(c);
const pub = a => ({ key: a.key, name: a.name, av: a.av, col: a.col });
const self = a => ({ ...pub(a), dev: !!a.dev });
async function getJ(env, k, d) { const v = await env.TTG_KV.get(k); if (!v) return d; try { return JSON.parse(v) } catch (e) { return d } }
const putJ = (env, k, v, o) => env.TTG_KV.put(k, JSON.stringify(v), o);
const getCfg = async env => ({ devLock: false, signup: true, ...(await getJ(env, 'cfg', {})) });
async function idxSet(env, a, gone) { const l = (await getJ(env, 'idx', [])).filter(x => x.key != a.key && x.key != gone); if (!a.removed) l.push(pub(a)); l.sort((x, y) => x.name.localeCompare(y.name)); await putJ(env, 'idx', l) }
async function who(env, tok) {
  if (!/^[0-9a-f]{32}$/.test(String(tok || ''))) return null; const v = await env.TTG_KV.get('t:' + tok); if (!v) return null;
  const [k, g] = v.split('|'), a = await getJ(env, 'a:' + k, null); return a && !a.off && (a.gen || 0) === +(g || 0) ? a : null;
}
async function token(env, a) { const tok = rhex(16); await env.TTG_KV.put('t:' + tok, a.key + '|' + (a.gen || 0)); return tok }
async function setPin(a, pin) { a.salt = rhex(8); a.ph = await phash(a.salt, pin) }
async function makeAccount(env, m, out) {
  const name = cname(m.name), key = nkey(name); if (key.length < 2) return out({ error: 'Pick a name with at least 2 letters or numbers.' }, 400); if (!okPin(m.pin)) return out({ error: 'The PIN must be 4 digits.' }, 400);
  if (await env.TTG_KV.get('a:' + key)) return out({ error: 'Someone already has the name ' + name + '. Pick another, or sign in if it is you.' }, 409);
  const at = new Date().toISOString(), a = { name, key, av: okAv(m.av) ? m.av : 0, col: okCol(m.col) ? m.col : '', at, seen: at, gen: Date.now() % 1e9 };   // a new gen, so an old sign-in never fits a re-used name
  await setPin(a, m.pin); await putJ(env, 'a:' + key, a); await idxSet(env, a); return a;
}

/* ---- stats: one round added to a player's numbers and to the course's records ---- */
const newSt = name => ({ name, rounds: 0, holes: 0, strokes: 0, birdies: 0, eagles: 0, aces: 0, pars: 0, best: {}, bird: {}, recent: [], bstreak: 0, ach: {} });
const newRec = () => ({ holes: [], rounds: [] });
function applyPlayer(rd, p, st, rec, before, res) {
  const { pars, ck, at, id, course } = rd, u = [];
  const done = p.sc.length === pars.length && p.sc.every(v => v != null), tot = done ? p.sc.reduce((a, b) => a + b, 0) : null;
  st.name = p.name; let hasB = false;
  p.sc.forEach((v, h) => {
    if (v == null) return; st.holes++; st.strokes += v; const d = v - pars[h];
    if (v == 1) st.aces++; if (d <= -2) st.eagles++; else if (d == -1) st.birdies++; else if (d == 0) st.pars++;
    if (d <= -1) { hasB = true; (st.bird[ck] = st.bird[ck] || Array(pars.length).fill(0))[h] = 1 }
    const H = rec.holes[h] = rec.holes[h] || [];
    if (H.length < 5 || v < H[H.length - 1].s) {
      H.push({ s: v, key: p.key, name: p.name, at }); H.sort((a, b) => a.s - b.s || a.at.localeCompare(b.at)); H.length = Math.min(H.length, 5);
      if (before[h] != null && v < before[h]) { const o = res.newRecords.find(x => x.hole == h + 1); if (!o) res.newRecords.push({ hole: h + 1, s: v, name: p.name, key: p.key }); else if (v < o.s) Object.assign(o, { s: v, name: p.name, key: p.key }) }
    }
  });
  if (done) {
    st.rounds++; const b = st.best[ck]; if (b && tot < b.tot) { res.pbs.push({ key: p.key, name: p.name, tot, was: b.tot }); if (!st.ach.c_pb) u.push('c_pb') }
    if (!b || tot < b.tot) st.best[ck] = { tot, at, id };
    rec.rounds.push({ tot, key: p.key, name: p.name, at, id }); rec.rounds.sort((a, b) => a.tot - b.tot || a.at.localeCompare(b.at)); rec.rounds.length = Math.min(rec.rounds.length, 10);
    st.recent.unshift({ id, course, tot, at }); st.recent.length = Math.min(st.recent.length, 20);
    st.bstreak = hasB ? (st.bstreak || 0) + 1 : 0;
    if (st.rounds >= 10 && !st.ach.c_r10) u.push('c_r10');
    if (st.bstreak >= 3 && !st.ach.c_bstr) u.push('c_bstr');
    if ((st.bird[ck] || []).length >= pars.length && st.bird[ck].every(Boolean) && !(st.ach.c_coll || {})[ck]) u.push('c_coll');
  }
  u.forEach(k => { if (k == 'c_coll') { st.ach.c_coll = st.ach.c_coll || {}; st.ach.c_coll[ck] = at } else st.ach[k] = st.ach[k] || at });
  if (u.length) res.unlocks[p.key] = [...new Set(u)];
}
const holeBests = (rec, pars) => pars.map((_, h) => rec.holes[h] && rec.holes[h].length ? rec.holes[h][0].s : null);

// after rounds are removed or moved: work out every player's stats and every course's records again
async function rebuild(env, log, oldCourses, goneKeys) {
  const sts = {}, recs = {}, res = { newRecords: [], unlocks: {}, pbs: [] };
  for (const rd of log) { const rec = recs[rd.ck] = recs[rd.ck] || newRec(), before = holeBests(rec, rd.pars); for (const p of rd.players) if (p.key) applyPlayer(rd, p, sts[p.key] = sts[p.key] || newSt(p.name), rec, before, res) }
  await putJ(env, 'rlog', log);
  const keys = new Set([...(await getJ(env, 'idx', [])).map(x => x.key), ...(goneKeys || [])]);
  for (const k of keys) { if (sts[k]) await putJ(env, 'st:' + k, sts[k]); else await env.TTG_KV.delete('st:' + k) }
  for (const ck of new Set([...(oldCourses || []), ...Object.keys(recs)])) { if (recs[ck]) await putJ(env, 'rec:' + ck, recs[ck]); else await env.TTG_KV.delete('rec:' + ck) }
}
// change the players in the saved rounds (f returns the new entry, or null to take it out), then rebuild
async function rewrite(env, f, goneKeys) {
  const log = await getJ(env, 'rlog', []), courses = [...new Set(log.map(r => r.ck))];
  const next = log.map(rd => ({ ...rd, players: rd.players.map(p => f(p, rd)).filter(Boolean) })).filter(rd => rd.players.some(p => p.key));
  await rebuild(env, next, courses, goneKeys);
}
async function removeAccount(env, a) {
  await env.TTG_KV.delete('a:' + a.key); await env.TTG_KV.delete('f:' + a.key); await idxSet(env, { ...a, removed: true });
  await rewrite(env, p => p.key === a.key ? null : p, [a.key]);
}

async function stats(req, env, url, out) {
  const P = url.pathname;
  if (req.method === 'GET') {
    if (P === '/acct/list') return out({ ok: true, players: await getJ(env, 'idx', []) });
    if (P === '/acct/config') return out({ ok: true, ...(await getCfg(env)) });
    if (P === '/stats/records') { const c = ckey(url.searchParams.get('course')); return out({ ok: true, course: c, rec: await getJ(env, 'rec:' + c, newRec()) }) }
    if (P === '/stats/player') { const k = nkey(url.searchParams.get('key')); const a = await getJ(env, 'a:' + k, null); if (!a) return out({ error: 'No such player.' }, 404); return out({ ok: true, player: pub(a), st: await getJ(env, 'st:' + k, null) }) }
    if (P === '/stats/players') { const l = await getJ(env, 'idx', []); const r = []; for (const p of l.slice(0, 200)) { const st = await getJ(env, 'st:' + p.key, null); r.push({ ...p, rounds: st ? st.rounds : 0, birdies: st ? st.birdies : 0, eagles: st ? st.eagles : 0, avg: st && st.holes ? Math.round(st.strokes / st.holes * 100) / 100 : null }) } return out({ ok: true, players: r }) }
    return out({ error: 'Not found' }, 404);
  }
  if (req.method !== 'POST') return out({ error: 'Not found' }, 404);
  const m = await req.json().catch(() => ({})) || {};
  if (P.startsWith('/admin/')) return admin(req, env, P.slice(7), m, out);
  if (P === '/acct/create') {
    if (!(await getCfg(env)).signup) return out({ error: 'New accounts are closed. Ask the course owner to make one for you.' }, 403);
    const a = await makeAccount(env, m, out); if (a instanceof Response) return a;
    return out({ ok: true, token: await token(env, a), player: self(a) });
  }
  if (P === '/acct/login') {
    const key = nkey(m.name), a = await getJ(env, 'a:' + key, null); if (!a) return out({ error: 'No player called ' + cname(m.name) + '. Check the name, or make a new account.' }, 404);
    if (a.off) return out({ error: 'This account is suspended. Ask the course owner.' }, 403);
    const fk = 'f:' + key, fails = +(await env.TTG_KV.get(fk) || 0); if (fails >= 5) return out({ error: 'Too many wrong PINs. Try again in 15 minutes, or ask the course owner to reset it.' }, 429);
    if (!okPin(m.pin) || await phash(a.salt, m.pin) !== a.ph) { await env.TTG_KV.put(fk, String(fails + 1), { expirationTtl: 900 }); return out({ error: 'That PIN is not right.' }, 403) }
    if (fails) await env.TTG_KV.delete(fk); a.seen = new Date().toISOString(); await putJ(env, 'a:' + key, a);
    return out({ ok: true, token: await token(env, a), player: self(a) });
  }
  if (P === '/round') return round(env, m, out);
  // the rest is a signed-in player looking after their own account
  const a = await who(env, m.token); if (!a) return out({ error: 'Please sign in again.' }, 401);
  if (P === '/acct/me') return out({ ok: true, player: self(a) });
  if (P === '/acct/update') {
    if (okAv(m.av)) a.av = m.av; if (okCol(m.col)) a.col = m.col;
    let changed = false;
    if (m.pin != null) {
      const fk = 'f:' + a.key, fails = +(await env.TTG_KV.get(fk) || 0); if (fails >= 5) return out({ error: 'Too many wrong PINs. Try again in 15 minutes.' }, 429);
      if (!okPin(m.oldPin) || await phash(a.salt, m.oldPin) !== a.ph) { await env.TTG_KV.put(fk, String(fails + 1), { expirationTtl: 900 }); return out({ error: 'Your current PIN is not right.' }, 403) }
      if (!okPin(m.pin)) return out({ error: 'The new PIN must be 4 digits.' }, 400);
      await setPin(a, m.pin); a.gen = (a.gen || 0) + 1; changed = true;   // a new PIN signs out other devices
    }
    await putJ(env, 'a:' + a.key, a); await idxSet(env, a); return out({ ok: true, player: self(a), ...(changed ? { token: await token(env, a) } : {}) });
  }
  if (P === '/acct/signout') { a.gen = (a.gen || 0) + 1; await putJ(env, 'a:' + a.key, a); return out({ ok: true }) }
  if (P === '/acct/delete') {
    if (!okPin(m.pin) || await phash(a.salt, m.pin) !== a.ph) return out({ error: 'That PIN is not right.' }, 403);
    await removeAccount(env, a); return out({ ok: true });
  }
  return out({ error: 'Not found' }, 404);
}

/* ---- the course owner's account admin: every request carries the ADMIN_CODE ---- */
async function admin(req, env, op, m, out) {
  if (!env.ADMIN_CODE || env.ADMIN_CODE.length < 8) return out({ error: 'Account admin is not switched on: add a secret named ADMIN_CODE (8 characters or more) to the relay in Cloudflare.' }, 501);
  const ip = req.headers.get('CF-Connecting-IP') || 'local', fk = 'af:' + ip, fails = +(await env.TTG_KV.get(fk) || 0);
  if (fails >= 10) return out({ error: 'Too many wrong admin codes. Try again in 15 minutes.' }, 429);
  if (!same(req.headers.get('X-TTG-Admin') || '', env.ADMIN_CODE)) { await env.TTG_KV.put(fk, String(fails + 1), { expirationTtl: 900 }); return out({ error: 'That admin code is not right.' }, 403) }
  const note = async t => { const l = await getJ(env, 'alog', []); l.unshift({ at: new Date().toISOString(), t }); l.length = Math.min(l.length, 200); await putJ(env, 'alog', l) };
  const info = async a => { const st = await getJ(env, 'st:' + a.key, null); return { ...self(a), at: a.at, seen: a.seen, off: !!a.off, note: a.note || '', locked: +(await env.TTG_KV.get('f:' + a.key) || 0) >= 5, rounds: st ? st.rounds : 0 } };

  if (op === 'overview') {
    const players = []; for (const p of (await getJ(env, 'idx', [])).slice(0, 200)) { const a = await getJ(env, 'a:' + p.key, null); if (a) players.push(await info(a)) }
    return out({ ok: true, players, cfg: await getCfg(env), rounds: (await getJ(env, 'rlog', [])).length, log: await getJ(env, 'alog', []) });
  }
  if (op === 'rounds') { const k = m.key ? nkey(m.key) : ''; return out({ ok: true, rounds: (await getJ(env, 'rlog', [])).filter(r => !k || r.players.some(p => p.key === k)).slice(-100).reverse() }) }
  if (op === 'delround') {
    const log = await getJ(env, 'rlog', []), r = log.find(x => x.id === m.id); if (!r) return out({ error: 'No such round.' }, 404);
    await rebuild(env, log.filter(x => x !== r), [...new Set(log.map(x => x.ck))]); await note('Deleted a round: ' + r.course + ', ' + r.players.map(p => p.name).join(', ') + ' (' + r.at.slice(0, 10) + ')'); return out({ ok: true });
  }
  if (op === 'cfg') {
    const c = await getCfg(env);
    if (typeof m.signup === 'boolean') c.signup = m.signup;
    if (typeof m.devLock === 'boolean') {
      if (m.devLock) { let any = false; for (const p of await getJ(env, 'idx', [])) { const a = await getJ(env, 'a:' + p.key, null); if (a && a.dev && !a.off) { any = true; break } } if (!any) return out({ error: 'Give at least one account developer status first.' }, 400) }
      c.devLock = m.devLock;
    }
    await putJ(env, 'cfg', c); await note('Settings: Developer menu ' + (c.devLock ? 'for developer accounts only' : 'open to everyone') + ', new accounts ' + (c.signup ? 'open' : 'closed')); return out({ ok: true, cfg: c });
  }
  if (op === 'export') {
    const accounts = []; for (const p of await getJ(env, 'idx', [])) { const a = await getJ(env, 'a:' + p.key, null); if (a) { const { salt, ph, gen, ...rest } = a; accounts.push(rest) } }
    return out({ ok: true, at: new Date().toISOString(), accounts, rounds: await getJ(env, 'rlog', []), cfg: await getCfg(env), log: await getJ(env, 'alog', []) });   // PINs are never included
  }
  if (op === 'create') { const a = await makeAccount(env, m, out); if (a instanceof Response) return a; await note('Made the account ' + a.name); return out({ ok: true, player: self(a) }) }

  // everything below is about one account
  const a = await getJ(env, 'a:' + nkey(m.key), null); if (!a) return out({ error: 'No such account. Refresh the list.' }, 404);
  if (op === 'player') return out({ ok: true, player: await info(a), st: await getJ(env, 'st:' + a.key, null) });
  if (op === 'edit') {
    const did = [], oldKey = a.key, oldName = a.name;
    let name = a.name, key = a.key;
    if (m.name != null && cname(m.name) !== a.name) {
      name = cname(m.name); key = nkey(name); if (key.length < 2) return out({ error: 'The name needs at least 2 letters or numbers.' }, 400);
      if (key !== oldKey && await env.TTG_KV.get('a:' + key)) return out({ error: 'Another account already has that name. Use Merge to join them.' }, 409);
    }
    if (m.pin != null && m.pin !== '') { if (!okPin(m.pin)) return out({ error: 'The new PIN must be 4 digits.' }, 400); await setPin(a, m.pin); a.gen = (a.gen || 0) + 1; await env.TTG_KV.delete('f:' + oldKey); did.push('new PIN') }
    if (okAv(m.av) && m.av !== a.av) { a.av = m.av; did.push('golfer') }
    if (okCol(m.col) && m.col !== a.col) { a.col = m.col; did.push('colour') }
    if (typeof m.note === 'string') { const n = m.note.replace(/[<>`\u0000-\u0008\u000b-\u001f]/g, '').slice(0, 300); if (n !== (a.note || '')) { a.note = n; did.push('note') } }
    if (typeof m.dev === 'boolean' && m.dev !== !!a.dev) { a.dev = m.dev; did.push(m.dev ? 'developer status given' : 'developer status removed') }
    if (typeof m.off === 'boolean' && m.off !== !!a.off) { a.off = m.off; if (m.off) a.gen = (a.gen || 0) + 1; did.push(m.off ? 'suspended' : 'restored') }
    const renamed = name !== oldName; a.name = name; a.key = key;
    await putJ(env, 'a:' + key, a); if (key !== oldKey) { await env.TTG_KV.delete('a:' + oldKey); await env.TTG_KV.delete('f:' + oldKey) }
    await idxSet(env, a, oldKey);
    if (renamed) { await rewrite(env, p => p.key === oldKey ? { ...p, key, name } : p, [oldKey]); did.unshift('renamed from ' + oldName) }
    if (did.length) await note(name + ': ' + did.join(', '));
    return out({ ok: true, player: await info(a) });
  }
  if (op === 'signout') { a.gen = (a.gen || 0) + 1; await putJ(env, 'a:' + a.key, a); await note(a.name + ': signed out on every device'); return out({ ok: true }) }
  if (op === 'unlock') { await env.TTG_KV.delete('f:' + a.key); await note(a.name + ': PIN lock cleared'); return out({ ok: true }) }
  if (op === 'resetstats') { await rewrite(env, p => p.key === a.key ? null : p, [a.key]); await note(a.name + ': stats and records reset'); return out({ ok: true }) }
  if (op === 'delete') { await removeAccount(env, a); await note('Deleted the account ' + a.name); return out({ ok: true }) }
  if (op === 'merge') {   // a's rounds move to the other account, then a is deleted
    const b = await getJ(env, 'a:' + nkey(m.into), null); if (!b || b.key === a.key) return out({ error: 'Pick a different account to merge into.' }, 400);
    await env.TTG_KV.delete('a:' + a.key); await env.TTG_KV.delete('f:' + a.key); await idxSet(env, { ...a, removed: true });
    await rewrite(env, (p, rd) => p.key !== a.key ? p : rd.players.some(q => q.key === b.key) ? null : { ...p, key: b.key, name: b.name }, [a.key]);
    await note('Merged ' + a.name + ' into ' + b.name); return out({ ok: true });
  }
  return out({ error: 'Not found' }, 404);
}

// a finished round: saved once (by its id), then each signed-in player's career stats and the course records are updated
async function round(env, m, out) {
  const me = await who(env, m.token); if (!me) return out({ error: 'Please sign in again.' }, 401);
  const id = String(m.id || '').replace(/[^\w-]/g, '').slice(0, 40); if (id.length < 8) return out({ error: 'Bad round.' }, 400);
  const log = await getJ(env, 'rlog', []); if (log.some(r => r.id === id)) return out({ ok: true, dup: true, newRecords: [], unlocks: {}, pbs: [] });
  const pars = Array.isArray(m.pars) ? m.pars.slice(0, 18).map(v => Math.max(1, Math.min(9, v | 0))) : []; if (!pars.length) return out({ error: 'Bad round.' }, 400);
  const course = String(m.courseName || 'Course').replace(/[<>&"'`\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Course', ck = ckey(course), at = new Date().toISOString();
  const players = [];
  for (const p of (Array.isArray(m.players) ? m.players : []).slice(0, 8)) {
    let key = nkey(p.key); const a = key ? await getJ(env, 'a:' + key, null) : null; if (!a || a.off) key = '';   // a guest or a suspended account: not recorded
    players.push({ key, name: a ? a.name : cname(p.name), sc: (Array.isArray(p.sc) ? p.sc : []).slice(0, pars.length).map(v => v == null ? null : Math.max(1, Math.min(8, v | 0))) });
  }
  const rd = { id, course, ck, tee: String(m.tee || '').slice(0, 2), pars, at, by: me.key, players };
  const rec = await getJ(env, 'rec:' + ck, newRec()), res = { newRecords: [], unlocks: {}, pbs: [] }, before = holeBests(rec, pars);   // records as they stood before this round
  if (!players.some(p => p.key)) return out({ ok: true, ...res });
  log.push(rd); await putJ(env, 'rlog', log);
  for (const p of players) { if (!p.key) continue; const st = await getJ(env, 'st:' + p.key, newSt(p.name)); applyPlayer(rd, p, st, rec, before, res); await putJ(env, 'st:' + p.key, st) }
  await putJ(env, 'rec:' + ck, rec);
  return out({ ok: true, ...res });
}
