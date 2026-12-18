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
