// Folds approved submissions (submissions/*.json) into the game's files. Run by .github/workflows/apply-submissions.yml.
import fs from 'node:fs';
import path from 'node:path';
const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch (e) { return d } };
const wr = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 1) + '\n') };
const SUB = 'submissions', PACK = 'courses/pack.json', LAY = 'layout.json';
const subs = fs.existsSync(SUB) ? fs.readdirSync(SUB).filter(f => f.endsWith('.json')).sort() : [];
if (!subs.length) { console.log('no submissions'); process.exit(0) }
const pack = rd(PACK, { courses: {} }); pack.courses = pack.courses || {};
const lay = rd(LAY, { skins: {}, css: {} }); lay.skins = lay.skins || {}; lay.css = lay.css || {}; lay.colors = lay.colors || {};
const ID = /^[A-Za-z0-9_-]{1,60}$/, done = [];
// timing bar settings (sent with a course or a design when the sender ticks the box): kept whole, checked against the game's limits
const TMZ = { sp: [50, 200, 100], lt: [50, 200, 100], dk: [50, 300, 100], need: [10, 100, 50] }, NCLUB = 6, NTIER = 4;
const tmOne = o => { const t = {}; for (const [k, [lo, hi, d]] of Object.entries(TMZ)) { const v = Number((o || {})[k]); t[k] = Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : d } return t };
const tmClub = o => ({ t: Array.from({ length: NTIER }, (_, i) => tmOne(o && Array.isArray(o.t) ? o.t[i] : o)) });
const TMCK = ['bar', 'bd', 'lt', 'dk', 'dot', 'mid'];   // timing bar colours, per look
const tmCol = o => { const r = {}; if (o && typeof o == 'object') for (const sk of Object.keys(o)) { if (!/^[\w-]{1,12}$/.test(sk)) continue; const v = o[sk], t = {}; if (v && typeof v == 'object') for (const k of TMCK) if (/^#[0-9a-fA-F]{6}$/.test(v[k] || '')) t[k] = v[k].toLowerCase(); if (Object.keys(t).length) r[sk] = t } return r };
const tmAll = o => ({ c: Array.from({ length: NCLUB }, (_, i) => tmClub(o && Array.isArray(o.c) ? o.c[i] : o)), col: tmCol(o && o.col) });
let timing = false;
const takeTiming = (t, who) => { if (t && typeof t == 'object') { lay.timing = tmAll(t); timing = true; done.push('timing bar settings from ' + who) } };
// a design change is kept as the difference from the game's built-in design; null means "back to automatic" and is kept, so the game removes that setting too
const merge = (a, d) => { const o = a && typeof a == 'object' && !Array.isArray(a) ? a : {}; for (const k of Object.keys(d || {})) { const v = d[k]; if (v && typeof v == 'object' && !Array.isArray(v)) o[k] = merge(o[k], v); else o[k] = v } return o };
// submissions are applied oldest first, so a later one wins where two change the same thing
subs.map(f => ({ f, s: rd(path.join(SUB, f), null) })).filter(x => x.s).sort((a, b) => String(a.s.at).localeCompare(String(b.s.at))).forEach(({ f, s }) => {
  try {
    if (s.kind === 'course' && s.course && ID.test(s.course.id || '')) {
      const c = s.course, id = c.id;
      if (c.remove) { delete pack.courses[id]; try { fs.unlinkSync('courses/src/' + id + '.json') } catch (e) { } }
      else { const e = c.entry || {}; e.id = id; e.at = Date.parse(s.at) || Date.now(); e.by = s.who; pack.courses[id] = e; if (c.src) wr('courses/src/' + id + '.json', c.src) }
      done.push((c.remove ? 'restored ' : '') + (c.entry && c.entry.n || id) + ' from ' + s.who); takeTiming(c.timing, s.who);
    } else if (s.kind === 'layout' && s.layout && s.layout.skin === 'all' && s.layout.all && typeof s.layout.all == 'object') {
      // Save & send everything: every look's design, custom CSS and colours in one change
      const A = s.layout.all, SK = /^[\w-]{1,10}$/, looks = new Set();
      for (const [k, d] of Object.entries(A.skins || {})) if (SK.test(k) && d && typeof d == 'object') { lay.skins[k] = merge(lay.skins[k], d); looks.add(k) }
      for (const [k, c] of Object.entries(A.css || {})) if (SK.test(k) && typeof c == 'string') { lay.css[k] = c.slice(0, 50000); looks.add(k) }
      for (const [k, c] of Object.entries(A.colors || {})) { if (!SK.test(k) || !c || typeof c != 'object') continue; const t = lay.colors[k] = lay.colors[k] || {};
        for (const [q, v] of Object.entries(c)) if (/^[A-Za-z]{1,12}$/.test(q) && (v === 'skin' || /^#[0-9a-fA-F]{6}$/.test(v))) t[q] = v === 'skin' ? v : v.toLowerCase();
        looks.add(k) }
      if (looks.size) done.push([...looks].join(', ') + ' design from ' + s.who); takeTiming(s.layout.timing, s.who);
    } else if (s.kind === 'layout' && s.layout && /^[\w-]{1,10}$/.test(s.layout.skin || '')) {
      const L = s.layout; lay.skins[L.skin] = merge(lay.skins[L.skin], L.diff || {}); if (typeof L.css === 'string') lay.css[L.skin] = L.css.slice(0, 50000);
      if (Object.keys(L.diff || {}).length || typeof L.css === 'string') done.push(L.skin + ' design from ' + s.who); takeTiming(L.timing, s.who);
    }
  } catch (e) { console.log('skipped', f, e.message) }
  fs.unlinkSync(path.join(SUB, f));
});
pack.v = Date.now(); wr(PACK, pack);
if (timing || subs.some(f => /^layout-/.test(f)) || fs.existsSync(LAY)) { lay.v = Date.now(); wr(LAY, lay) }
// pictures that no course uses any more are removed
const used = new Set(); const scan = o => JSON.stringify(o).replace(/courses\/(?:img|src-img)\/[A-Za-z0-9._-]+\.png/g, m => (used.add(m), m));
scan(pack); if (fs.existsSync('courses/src')) for (const f of fs.readdirSync('courses/src')) scan(rd('courses/src/' + f, {}));
for (const d of ['courses/img', 'courses/src-img']) if (fs.existsSync(d)) for (const f of fs.readdirSync(d)) if (!used.has(d + '/' + f)) fs.unlinkSync(d + '/' + f);
fs.writeFileSync('.applied', done.join('; ').slice(0, 200));
console.log('applied:', done.join('; '));
