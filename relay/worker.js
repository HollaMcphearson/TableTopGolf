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
   Bindings (Settings > Bindings), for player accounts, round stats and records (24 Dec 2026):
     TTG_KV         KV namespace: player accounts, finished rounds, hole records and career stats
   ============================================================================ */
const API = 'https://api.github.com';
const PATH_OK = /^courses\/(img|src-img)\/[A-Za-z0-9._-]{1,80}\.png$/;
const MAX_BLOB = 12 * 1024 * 1024;       // base64 characters in one picture
const MAX_FILES = 80;

export default {
  async fetch(req, env) {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-TTG-Code', 'Access-Control-Max-Age': '86400' };
    const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/') return out({ ok: true, what: 'Table Top Golf relay', repo: env.REPO || '' });
    if (url.pathname.startsWith('/acct') || url.pathname.startsWith('/stats') || url.pathname === '/round') {   // accounts and stats: no course code needed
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
   Player accounts, rounds and records (24 Dec 2026). Everything lives in the TTG_KV database:
     a:<key>        account: { name, key, salt, ph (PIN hash), av, col, at }       key = the name in lower case, letters and digits only
     t:<token>      a sign-in on a device -> key
     f:<key>        wrong-PIN count (expires after 15 minutes)
     idx            list of accounts: [{ key, name, av, col }]
     r:<id>         one finished round
     st:<key>       career stats for one player
     rec:<course>   records for one course: best 5 scores on each hole, best 10 rounds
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
async function getJ(env, k, d) { const v = await env.TTG_KV.get(k); if (!v) return d; try { return JSON.parse(v) } catch (e) { return d } }
const putJ = (env, k, v, o) => env.TTG_KV.put(k, JSON.stringify(v), o);
async function idxSet(env, a) { const l = await getJ(env, 'idx', []); const i = l.findIndex(x => x.key == a.key); if (i >= 0) l[i] = pub(a); else l.push(pub(a)); l.sort((x, y) => x.name.localeCompare(y.name)); await putJ(env, 'idx', l) }
async function who(env, tok) { if (!/^[0-9a-f]{32}$/.test(String(tok || ''))) return null; const k = await env.TTG_KV.get('t:' + tok); return k ? await getJ(env, 'a:' + k, null) : null }

async function stats(req, env, url, out) {
  const P = url.pathname;
  if (req.method === 'GET') {
    if (P === '/acct/list') return out({ ok: true, players: await getJ(env, 'idx', []) });
    if (P === '/stats/records') { const c = ckey(url.searchParams.get('course')); return out({ ok: true, course: c, rec: await getJ(env, 'rec:' + c, { holes: [], rounds: [] }) }) }
    if (P === '/stats/player') { const k = nkey(url.searchParams.get('key')); const a = await getJ(env, 'a:' + k, null); if (!a) return out({ error: 'No such player.' }, 404); return out({ ok: true, player: pub(a), st: await getJ(env, 'st:' + k, null) }) }
    if (P === '/stats/players') { const l = await getJ(env, 'idx', []); const r = []; for (const p of l.slice(0, 60)) { const st = await getJ(env, 'st:' + p.key, null); r.push({ ...p, rounds: st ? st.rounds : 0, birdies: st ? st.birdies : 0, eagles: st ? st.eagles : 0, avg: st && st.holes ? Math.round(st.strokes / st.holes * 100) / 100 : null }) } return out({ ok: true, players: r }) }
    return out({ error: 'Not found' }, 404);
  }
  if (req.method !== 'POST') return out({ error: 'Not found' }, 404);
  const m = await req.json().catch(() => ({}));
  if (P === '/acct/create') {
    const name = cname(m.name), key = nkey(name); if (key.length < 2) return out({ error: 'Pick a name with at least 2 letters or numbers.' }, 400); if (!okPin(m.pin)) return out({ error: 'The PIN must be 4 digits.' }, 400);
    if (await env.TTG_KV.get('a:' + key)) return out({ error: 'Someone already has the name ' + name + '. Pick another, or sign in if it is you.' }, 409);
    const salt = rhex(8), a = { name, key, salt, ph: await phash(salt, m.pin), av: okAv(m.av) ? m.av : 0, col: okCol(m.col) ? m.col : '', at: new Date().toISOString() };
    await putJ(env, 'a:' + key, a); await idxSet(env, a); const tok = rhex(16); await env.TTG_KV.put('t:' + tok, key);
    return out({ ok: true, token: tok, player: pub(a) });
  }
  if (P === '/acct/login') {
    const key = nkey(m.name), a = await getJ(env, 'a:' + key, null); if (!a) return out({ error: 'No player called ' + cname(m.name) + '. Check the name, or make a new account.' }, 404);
    const fk = 'f:' + key, fails = +(await env.TTG_KV.get(fk) || 0); if (fails >= 5) return out({ error: 'Too many wrong PINs. Try again in 15 minutes, or ask the course owner to reset it.' }, 429);
    if (!okPin(m.pin) || await phash(a.salt, m.pin) !== a.ph) { await env.TTG_KV.put(fk, String(fails + 1), { expirationTtl: 900 }); return out({ error: 'That PIN is not right.' }, 403) }
    if (fails) await env.TTG_KV.delete(fk); const tok = rhex(16); await env.TTG_KV.put('t:' + tok, key);
    return out({ ok: true, token: tok, player: pub(a) });
  }
  if (P === '/acct/update') {
    const a = await who(env, m.token); if (!a) return out({ error: 'Please sign in again.' }, 401);
    if (okAv(m.av)) a.av = m.av; if (okCol(m.col)) a.col = m.col; if (okPin(m.pin)) { a.salt = rhex(8); a.ph = await phash(a.salt, m.pin) }
    await putJ(env, 'a:' + a.key, a); await idxSet(env, a); return out({ ok: true, player: pub(a) });
  }
  if (P === '/acct/reset') {   // the owner resets a forgotten PIN with the Course_Push code
    const code = req.headers.get('X-TTG-Code') || ''; if (!env.TRUSTED_CODE || !same(code, env.TRUSTED_CODE)) return out({ error: 'Only the course owner (Course_Push code) can reset a PIN.' }, 403);
    const key = nkey(m.name), a = await getJ(env, 'a:' + key, null); if (!a) return out({ error: 'No such player.' }, 404); if (!okPin(m.pin)) return out({ error: 'The new PIN must be 4 digits.' }, 400);
    a.salt = rhex(8); a.ph = await phash(a.salt, m.pin); await putJ(env, 'a:' + key, a); await env.TTG_KV.delete('f:' + key); return out({ ok: true });
  }
  if (P === '/round') return round(env, m, out);
  return out({ error: 'Not found' }, 404);
}

// a finished round: saved once (by its id), then each signed-in player's career stats and the course records are updated
async function round(env, m, out) {
  const me = await who(env, m.token); if (!me) return out({ error: 'Please sign in again.' }, 401);
  const id = String(m.id || '').replace(/[^\w-]/g, '').slice(0, 40); if (id.length < 8) return out({ error: 'Bad round.' }, 400);
  if (await env.TTG_KV.get('r:' + id)) return out({ ok: true, dup: true, newRecords: [], unlocks: {}, pbs: [] });
  const pars = Array.isArray(m.pars) ? m.pars.slice(0, 18).map(v => Math.max(1, Math.min(9, v | 0))) : []; if (!pars.length) return out({ error: 'Bad round.' }, 400);
  const course = String(m.courseName || 'Course').replace(/[<>&"'`\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Course', ck = ckey(course), at = new Date().toISOString();
  const players = (Array.isArray(m.players) ? m.players : []).slice(0, 8).map(p => ({ key: nkey(p.key), name: cname(p.name), sc: (Array.isArray(p.sc) ? p.sc : []).slice(0, pars.length).map(v => v == null ? null : Math.max(1, Math.min(8, v | 0))) }));
  const rd = { id, course, ck, tee: String(m.tee || '').slice(0, 2), pars, at, by: me.key, players };
  await putJ(env, 'r:' + id, rd);
  const rec = await getJ(env, 'rec:' + ck, { holes: [], rounds: [] }), newRecords = [], unlocks = {}, pbs = [];
  const before = pars.map((_, h) => rec.holes[h] && rec.holes[h].length ? rec.holes[h][0].s : null);   // records as they stood before this round
  for (const p of players) {
    if (!p.key || !(await env.TTG_KV.get('a:' + p.key))) continue;   // a guest: not recorded
    const done = p.sc.every(v => v != null), tot = done ? p.sc.reduce((a, b) => a + b, 0) : null, st = await getJ(env, 'st:' + p.key, { name: p.name, rounds: 0, holes: 0, strokes: 0, birdies: 0, eagles: 0, aces: 0, pars: 0, best: {}, bird: {}, recent: [], bstreak: 0, ach: {} });
    const u = [];
    st.name = p.name; let hasB = false;
    p.sc.forEach((v, h) => { if (v == null) return; st.holes++; st.strokes += v; const d = v - pars[h]; if (v == 1) st.aces++; if (d <= -2) st.eagles++; else if (d == -1) st.birdies++; else if (d == 0) st.pars++; if (d <= -1) { hasB = true; (st.bird[ck] = st.bird[ck] || Array(pars.length).fill(0))[h] = 1 }
      const H = rec.holes[h] = rec.holes[h] || []; if (H.length < 5 || v < H[H.length - 1].s) { H.push({ s: v, key: p.key, name: p.name, at }); H.sort((a, b) => a.s - b.s || a.at.localeCompare(b.at)); H.length = Math.min(H.length, 5); if (before[h] != null && v < before[h]) { const o = newRecords.find(x => x.hole == h + 1); if (!o) newRecords.push({ hole: h + 1, s: v, name: p.name, key: p.key }); else if (v < o.s) Object.assign(o, { s: v, name: p.name, key: p.key }) } } });
    if (done) {
      st.rounds++; const b = st.best[ck]; if (b && tot < b.tot) { pbs.push({ key: p.key, name: p.name, tot, was: b.tot }); if (!st.ach.c_pb) u.push('c_pb') }
      if (!b || tot < b.tot) st.best[ck] = { tot, at, id };
      rec.rounds.push({ tot, key: p.key, name: p.name, at, id }); rec.rounds.sort((a, b) => a.tot - b.tot || a.at.localeCompare(b.at)); rec.rounds.length = Math.min(rec.rounds.length, 10);
      st.recent.unshift({ id, course, tot, at }); st.recent.length = Math.min(st.recent.length, 20);
      st.bstreak = hasB ? (st.bstreak || 0) + 1 : 0;
      if (st.rounds >= 10 && !st.ach.c_r10) u.push('c_r10');
      if (st.bstreak >= 3 && !st.ach.c_bstr) u.push('c_bstr');
      if ((st.bird[ck] || []).length >= pars.length && st.bird[ck].every(Boolean) && !(st.ach.c_coll || {})[ck]) u.push('c_coll');
    }
    u.forEach(k => { if (k == 'c_coll') { st.ach.c_coll = st.ach.c_coll || {}; st.ach.c_coll[ck] = at } else st.ach[k] = st.ach[k] || at });
    if (u.length) unlocks[p.key] = [...new Set(u)];
    await putJ(env, 'st:' + p.key, st);
  }
  await putJ(env, 'rec:' + ck, rec);
  return out({ ok: true, newRecords, unlocks, pbs });
}
