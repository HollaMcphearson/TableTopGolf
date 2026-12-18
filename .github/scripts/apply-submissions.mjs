// Folds approved submissions (submissions/*.json) into the game's files. Run by .github/workflows/apply-submissions.yml.
import fs from 'node:fs';
import path from 'node:path';
const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch (e) { return d } };
const wr = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 1) + '\n') };
const SUB = 'submissions', PACK = 'courses/pack.json', LAY = 'layout.json';
const subs = fs.existsSync(SUB) ? fs.readdirSync(SUB).filter(f => f.endsWith('.json')).sort() : [];
if (!subs.length) { console.log('no submissions'); process.exit(0) }
const pack = rd(PACK, { courses: {} }); pack.courses = pack.courses || {};
const lay = rd(LAY, { skins: {}, css: {} }); lay.skins = lay.skins || {}; lay.css = lay.css || {};
const ID = /^[A-Za-z0-9_-]{1,60}$/, done = [];
// a design change is kept as the difference from the game's built-in design; null means "back to automatic" and is kept, so the game removes that setting too
const merge = (a, d) => { const o = a && typeof a == 'object' && !Array.isArray(a) ? a : {}; for (const k of Object.keys(d || {})) { const v = d[k]; if (v && typeof v == 'object' && !Array.isArray(v)) o[k] = merge(o[k], v); else o[k] = v } return o };
// submissions are applied oldest first, so a later one wins where two change the same thing
subs.map(f => ({ f, s: rd(path.join(SUB, f), null) })).filter(x => x.s).sort((a, b) => String(a.s.at).localeCompare(String(b.s.at))).forEach(({ f, s }) => {
  try {
    if (s.kind === 'course' && s.course && ID.test(s.course.id || '')) {
      const c = s.course, id = c.id;
      if (c.remove) { delete pack.courses[id]; try { fs.unlinkSync('courses/src/' + id + '.json') } catch (e) { } }
      else { const e = c.entry || {}; e.id = id; e.at = Date.parse(s.at) || Date.now(); e.by = s.who; pack.courses[id] = e; if (c.src) wr('courses/src/' + id + '.json', c.src) }
      done.push((c.remove ? 'restored ' : '') + (c.entry && c.entry.n || id) + ' from ' + s.who);
    } else if (s.kind === 'layout' && s.layout && /^[\w-]{1,10}$/.test(s.layout.skin || '')) {
      const L = s.layout; lay.skins[L.skin] = merge(lay.skins[L.skin], L.diff || {}); if (typeof L.css === 'string') lay.css[L.skin] = L.css.slice(0, 50000);
      done.push(L.skin + ' design from ' + s.who);
    }
  } catch (e) { console.log('skipped', f, e.message) }
  fs.unlinkSync(path.join(SUB, f));
});
pack.v = Date.now(); wr(PACK, pack);
if (subs.some(f => /^layout-/.test(f)) || fs.existsSync(LAY)) { lay.v = Date.now(); wr(LAY, lay) }
// pictures that no course uses any more are removed
const used = new Set(); const scan = o => JSON.stringify(o).replace(/courses\/(?:img|src-img)\/[A-Za-z0-9._-]+\.png/g, m => (used.add(m), m));
scan(pack); if (fs.existsSync('courses/src')) for (const f of fs.readdirSync('courses/src')) scan(rd('courses/src/' + f, {}));
for (const d of ['courses/img', 'courses/src-img']) if (fs.existsSync(d)) for (const f of fs.readdirSync(d)) if (!used.has(d + '/' + f)) fs.unlinkSync(d + '/' + f);
fs.writeFileSync('.applied', done.join('; ').slice(0, 200));
console.log('applied:', done.join('; '));
