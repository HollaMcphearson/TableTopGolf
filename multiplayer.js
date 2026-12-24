/* ============================================================================
   TABLE TOP GOLF: play on separate devices
   One device hosts (it runs the real game and rolls every die). Everyone else joins with a room code and
   sees the same game. On your turn your device unlocks the controls and sends your shot to the host; the
   host plays it and every device replays it with the same dice, then the host sends a snapshot of the
   official state so every screen stays identical.
   Devices connect directly (WebRTC via the free PeerJS matchmaking service): no server of ours.
   ========================================================================== */
(function () {
  if (window.TTG_MP || typeof S === 'undefined') return;
  const MP = window.TTG_MP = { ver: 'v19-accounts', info: '', role: null, code: '', cid: '', owners: [], clients: {}, slots: [], started: false, n: 0, seq: 0, mm: 0, q: [], busy: false, net: null, names: [], pending: false };
  const $q = s => document.querySelector(s), esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clean = s => String(s || '').replace(/[<>&"']/g, '').replace(/\s+/g, ' ').trim().slice(0, 14);
  const SAVEJ = 'ttg_mp_join';
  /* 23 Dec 2026: every connection this page opens (direct-route peers, relay clients) is kept in one list and shut properly when it
     fails, when someone leaves, and when the page is closed or reloaded. Before, failed reconnect tries left connections open in the
     background; they piled up until the matchmaking server refused new ones and only closing the browser cleared them. */
  const SOCKS = new Set();
  const track = o => { SOCKS.add(o); return o };
  const shut = o => { if (!o) return; SOCKS.delete(o); try { o.destroy ? o.destroy() : o.end && o.end(true) } catch (e) { } };
  MP.socks = () => SOCKS.size;
  addEventListener('pagehide', () => { SOCKS.forEach(shut) });

  /* ---------- connection layer (PeerJS); tests replace MP.net with an in-memory version ---------- */
  function loadPeer() {
    return new Promise((ok, no) => {
      if (window.Peer) return ok();
      const add = (u, f) => { const s = document.createElement('script'); s.src = u; s.onload = ok; s.onerror = f; document.head.appendChild(s); };
      add('https://unpkg.com/peerjs@1.5.5/dist/peerjs.min.js', () => add('https://cdn.jsdelivr.net/npm/peerjs@1.5.5/dist/peerjs.min.js', () => no(new Error('the direct-connection library would not load (the network may block it)'))));
    });
  }
  function wrap(c, peer) {   // peer: the guest's own peer object, shut along with the connection
    const w = { send: m => { try { c.send(m) } catch (e) { } }, onmsg: null, onclose: null, close: () => { try { c.close() } catch (e) { } if (peer) shut(peer) } };
    if (peer) { c.on('close', () => shut(peer)); c.on('error', () => shut(peer)) }
    c.on('data', d => w.onmsg && w.onmsg(d)); c.on('close', () => w.onclose && w.onclose()); c.on('error', () => w.onclose && w.onclose());
    return w;
  }
  const PeerNet = {
    host(code, onconn) {
      return loadPeer().then(() => new Promise((ok, no) => {
        const p = track(new Peer('ttgolf-' + code)); let opened = false;
        p.on('open', () => { opened = true; p.on('connection', c => { const w = wrap(c); onconn(w) }); ok({ close: () => { p._closing = true; shut(p) } }) });
        p.on('disconnected', () => { const again = () => { if (p._closing || p.destroyed || !p.disconnected) return; try { p.reconnect() } catch (e) { } setTimeout(again, 5000) }; setTimeout(again, 1000) });   // lost the matchmaking server (phone slept, wifi blip): keep the room's name and reconnect
        p.on('error', e => { if (!opened) { p._closing = true; shut(p) } no(e) });   // never opened (name taken, no network): shut it, or it lingers
      }));
    },
    join(code) {
      return loadPeer().then(() => new Promise((ok, no) => {
        const p = track(new Peer()), t = setTimeout(() => { shut(p); no(new Error('the direct connection timed out')) }, 15000);
        p.on('open', () => { const c = p.connect('ttgolf-' + code, { reliable: true, serialization: 'json' }); c.on('open', () => { clearTimeout(t); ok(wrap(c, p)) }); });
        p.on('error', e => { clearTimeout(t); shut(p); no(e.type == 'peer-unavailable' ? new Error('No game with that code. Check the code and that the host has opened the room.') : new Error('direct connection error: ' + (e.type || e.message || 'unknown'))) });
      }));
    }
  };

  /* ---------- backup route: free public relay servers (MQTT over secure websockets) ----------
     Used when a direct connection cannot be opened (strict wifi, mobile networks). Messages pass through the relay. */
  const BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt', 'wss://test.mosquitto.org:8081'];
  function loadMqtt() {
    return new Promise((ok, no) => {
      if (window.mqtt) return ok();
      const add = (u, f) => { const s = document.createElement('script'); s.src = u; s.onload = ok; s.onerror = f; document.head.appendChild(s); };
      add('https://unpkg.com/mqtt@5.10.1/dist/mqtt.min.js', () => add('https://cdn.jsdelivr.net/npm/mqtt@5.10.1/dist/mqtt.min.js', () => no(new Error('the relay library would not load (the network may block it)'))));
    });
  }
  function mqttOpen(url, ms) {
    return new Promise((ok, no) => {
      let c; try { c = track(mqtt.connect(url, { reconnectPeriod: 2000, connectTimeout: ms || 6000, clean: true, clientId: 'ttg_' + Math.random().toString(36).slice(2, 10) })) } catch (e) { return no(e) }
      const t = setTimeout(() => { shut(c); no(new Error('timeout')) }, (ms || 6000) + 500);
      c.once('connect', () => { clearTimeout(t); ok(c) }); c.on('error', () => { });
    });
  }
  function relayWrap(pub, dead) {
    const w = { onmsg: null, onclose: null, _s: 0, _r: 0, _seen: Date.now(), closed: false,
      send(m) { if (!w.closed) pub({ s: ++w._s, m }) },
      close() { if (w.closed) return; w.closed = true; clearInterval(w._hb); try { pub({ k: 'bye' }) } catch (e) { } dead && dead(); w.onclose && w.onclose() },
      _in(o) {
        w._seen = Date.now();
        if (o.k == 'bye') { if (!w.closed) { w.closed = true; clearInterval(w._hb); dead && dead(); w.onclose && w.onclose() } return }
        if (o.k || !o.s || o.s <= w._r) return; w._r = o.s; w.onmsg && w.onmsg(o.m);
      } };
    w._hb = setInterval(() => { if (w.closed) return clearInterval(w._hb); try { pub({ k: 'ping' }) } catch (e) { } if (Date.now() - w._seen > 45000) { w.closed = true; clearInterval(w._hb); dead && dead(); w.onclose && w.onclose() } }, 5000);
    return w;
  }
  const RelayNet = {
    async live(code) {   // true if another device is already hosting this room on the relay
      await loadMqtt(); const P = 'ttgolf/v1/' + code, gid = 'chk' + Math.random().toString(36).slice(2, 8);
      for (const url of BROKERS) {
        let c; try { c = await mqttOpen(url, 4000) } catch (e) { continue }
        const hit = await new Promise(ok => { const t = setTimeout(() => ok(false), 2500); c.on('message', (tp, pl) => { try { if (JSON.parse(pl.toString()).k == 'ack') { clearTimeout(t); ok(true) } } catch (e) { } }); c.subscribe(P + '/g/' + gid, { qos: 1 }, () => c.publish(P + '/h', JSON.stringify({ k: 'probe', g: gid }), { qos: 1 })) });
        shut(c); return hit;
      }
      return false;
    },
    async host(code, onconn) {
      await loadMqtt(); const P = 'ttgolf/v1/' + code, conns = [], guests = {};
      const pubAll = (topic, o) => conns.forEach(c => { try { c.publish(topic, JSON.stringify(o), { qos: 1 }) } catch (e) { } });
      let closed = false;
      await new Promise((ok, no) => { let left = BROKERS.length; BROKERS.forEach(u => mqttOpen(u, 5000).then(c => {
        if (closed) { shut(c); return }
        conns.push(c); MP.relayUp = conns.length; c.subscribe(P + '/h', { qos: 1 });
        c.on('message', (tp, pl) => {
          let o; try { o = JSON.parse(pl.toString()) } catch (e) { return } if (!o || !o.g) return;
          if (o.k == 'probe') { pubAll(P + '/g/' + o.g, { k: 'ack' }); return }
          let w = guests[o.g];
          if (!w) { if (o.k == 'ping' || o.k == 'bye') return; w = guests[o.g] = relayWrap(x => pubAll(P + '/g/' + o.g, x), () => { delete guests[o.g] }); onconn(w); }
          w._in(o);
        });
        ok();
      }).catch(() => { if (--left == 0 && !conns.length) no(new Error('no relay server could be reached from this network')) })) });   // ready at the first server that answers
      return { close: () => { closed = true; Object.values(guests).forEach(w => { try { w.close() } catch (e) { } }); conns.forEach(c => { shut(c); }) } };
    },
    async join(code) {
      await loadMqtt(); const P = 'ttgolf/v1/' + code, gid = 'g' + Math.random().toString(36).slice(2, 10); let reached = false;
      for (const url of BROKERS) {
        let c; try { c = await mqttOpen(url, 5000) } catch (e) { continue }
        reached = true;
        const w = await new Promise(ok => {
          const t = setTimeout(() => ok(null), 3500); let ww = null;
          c.on('message', (tp, pl) => { let o; try { o = JSON.parse(pl.toString()) } catch (e) { return } if (o.k == 'ack' && !ww) { clearTimeout(t); ww = relayWrap(x => c.publish(P + '/h', JSON.stringify(Object.assign({ g: gid }, x)), { qos: 1 }), () => shut(c)); const cl = ww.close; ww.close = function () { cl.apply(this, arguments); shut(c); }; ok(ww) } else if (ww) ww._in(o) });
          c.subscribe(P + '/g/' + gid, { qos: 1 }, () => c.publish(P + '/h', JSON.stringify({ k: 'probe', g: gid }), { qos: 1 }));
        });
        if (w) return w; shut(c);
      }
      throw new Error(reached ? 'No game with that code. Check the code and that the host has opened the room.' : 'no relay server could be reached from this network');
    }
  };
  /* host listens on both routes; a guest tries the direct route first and starts the relay route if it is slow */
  const BothNet = {
    async host(code, onconn, fresh) {
      if (fresh) {   // a new random code: nobody else can be using it, so no need to check the relay for an old room first
        const pP = PeerNet.host(code, onconn).catch(e => ({ err: e })), rP = RelayNet.host(code, onconn).catch(() => null);
        const p = await pP;
        if (p && p.err && p.err.type == 'unavailable-id') { rP.then(r => r && r.close()); throw p.err }
        if (p && p.err) { const r = await rP; if (!r) throw p.err; MP.directUp = false; return { close: () => r.close() } }
        MP.directUp = true; let r = null, shut = false; rP.then(x => { r = x; if (shut && x) x.close() });
        return { close: () => { shut = true; try { p.close() } catch (e) { } if (r) r.close() } };
      }
      const p = await PeerNet.host(code, onconn).catch(e => ({ err: e }));
      if (p && p.err && p.err.type == 'unavailable-id') throw p.err;   // the room's name is still taken: by a live host, or the last one for a minute after it closed
      if (await RelayNet.live(code).catch(() => false)) { if (!p.err) p.close(); const e = new Error('Room ' + code + ' is already open on another device or tab.'); e.type = 'in-use'; throw e }
      const r = await RelayNet.host(code, onconn).catch(() => null);
      if (p.err) { if (!r) throw p.err; return { close: () => r.close() } }
      return { close: () => { try { p.close() } catch (e) { } if (r) r.close() } };
    },
    join(code) {
      return new Promise((ok, no) => {
        let done = false, fails = 0; const errs = [];
        const win = w => { if (done) { try { w.close() } catch (e) { } return } done = true; ok(w) };
        const fail = (e, which) => { errs.push([which, e]); if (++fails == 2 && !done) { done = true; const ng = errs.find(x => /No game/.test(x[1].message)); no(ng ? ng[1] : new Error('Could not connect to that room.\nDirect route: ' + ((errs.find(x => x[0] == 'direct') || [0, { message: 'not tried' }])[1].message) + '.\nRelay route: ' + ((errs.find(x => x[0] == 'relay') || [0, { message: 'not tried' }])[1].message) + '.')) } };
        PeerNet.join(code).then(win, e => fail(e, 'direct'));
        setTimeout(() => { if (!done) RelayNet.join(code).then(win, e => fail(e, 'relay')); else fails++ }, 2500);
      });
    }
  };
  MP.nets = { Peer: PeerNet, Relay: RelayNet, Both: BothNet };
  setTimeout(() => { if (MP.net === BothNet) { loadPeer().catch(() => { }); loadMqtt().catch(() => { }) } }, 1500);
  MP.net = BothNet;

  /* ---------- shared helpers ---------- */
  MP.snapS = () => snapS();
  const SKIP = ['an', 'res', 'tm', 'ct', 'mX', 'mY', 'mg', 'sn', 'rsKey', 'pkKey', 'pk', 'lastKind', 'lastMsg', 'finFx', 'hist', 'pop', 'intro', 'cf', 'dxHide', 'club', 'aim', 'tok', 'vzG'];   // per-device things that are never compared or copied
  function snapS() { const o = {}; for (const k in S) { if (!SKIP.includes(k) && typeof S[k] != 'function') o[k] = S[k] } return JSON.parse(JSON.stringify(o)); }
  function snapAll() { return { S: snapS(), COL: Object.assign({}, COL), wind: H.map(h => [h[2], h[3]]), course: S.course || 0, owners: MP.owners.slice() }; }
  const dxBusy = () => typeof DX != 'undefined' && !!DX.busy;
  const ctxNow = () => ({ club: S.club, aim: S.aim, tok: (S.tok || [0, 0, 0, 0, 0]).slice() });
  const me = () => MP.role == 'host' ? 'host' : MP.cid;
  const mine = i => !MP.role || !MP.started || MP.owners[i == null ? S.cur : i] === me();
  function idle(pred, max) { return new Promise(res => { const t0 = Date.now(); (function chk() { if ((!S.an && !(dxBusy()) && (!pred || pred())) || Date.now() - t0 > (max || 25000)) return res(); setTimeout(chk, 60) })() }) }
  const uniqName = (nm, except) => { const all = new Set(Object.values(MP.clients).filter(c => c.cid != except).map(c => c.name.toLowerCase())); [...document.querySelectorAll('#app .nm')].forEach(i => { if (!i.readOnly) all.add(i.value.trim().toLowerCase()) }); all.add('host'); let n = nm || 'Player', k = 1, b = n; while (all.has(n.toLowerCase())) n = b.slice(0, 12) + ' ' + (++k); return n; };

  /* ---------- UI ---------- */
  function css() {
    if ($q('#mpcss')) return; const st = document.createElement('style'); st.id = 'mpcss';
    st.textContent = `#mppill{position:fixed;right:10px;bottom:10px;z-index:40;font:700 13px/1 system-ui,sans-serif;padding:8px 12px;border-radius:999px;border:0;background:rgba(20,30,40,.82);color:#fff;box-shadow:0 2px 8px rgba(0,0,0,.3);cursor:pointer}#mppill.off{background:#b4462e}
.mpc small,.mpd small{opacity:.8}.mpc .mpcode{font:900 34px/1 ui-monospace,monospace;letter-spacing:6px;padding:4px 10px;border-radius:10px;background:color-mix(in srgb,var(--ac,#e52521) 14%,transparent);display:inline-block;margin:4px 0}
.mpc .mpl{margin:6px 0;display:flex;flex-wrap:wrap;gap:6px}.mpc .mpl span{padding:3px 10px;border-radius:999px;border:2px solid var(--ln,#333);font-weight:800}.mpc .mpl span.off{opacity:.45}
.mpd{position:fixed;inset:0;z-index:120;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.55);padding:12px}.mpd .p{max-width:420px;width:100%;box-sizing:border-box;margin:0}.mpd input{width:100%;box-sizing:border-box;margin:3px 0 8px;font-size:18px}
.mplk{margin:8px 0}.mplk .avg{grid-template-columns:repeat(auto-fill,minmax(78px,1fr));max-height:230px;overflow:auto}.mplk .avg button.on{outline:3px solid var(--ac,#e52521)}.mplk .avg span{font-size:11px}.mpsw{display:flex;flex-wrap:wrap;gap:8px;margin:6px 0}.mpsw button{width:38px;height:38px;border-radius:50%;border:3px solid var(--ln,#333);padding:0;margin:0}.mpsw button.on{outline:3px solid var(--ac,#e52521);outline-offset:2px}.mpsw button:disabled{opacity:.25}
.mpd .mpx{background:#b3261e!important;border-color:#b3261e!important;color:#fff!important}.mpd .mprm button{margin:4px 6px 0 0}.mpd .mpcin{text-transform:uppercase;letter-spacing:6px;text-align:center;font-size:26px}.mpd .mpe{color:var(--pen,#c00);font-weight:800;min-height:1.2em;white-space:pre-line}
.mpbn{margin:0 0 8px;padding:8px 12px;border-radius:12px;border:3px dashed var(--ln,#333);background:color-mix(in srgb,var(--act,#ffd200) 35%,var(--pn,#fff));color:var(--ink,#000);font-weight:800;text-align:center}
#app.mpwait .swb{pointer-events:none;opacity:.5;filter:grayscale(.4)}\n.swb button.mpplw{opacity:.55;filter:grayscale(.6);cursor:not-allowed;animation:none!important}.swb .mppl{font-size:.7em;opacity:.8;margin-right:6px;text-transform:uppercase;letter-spacing:.5px}
.mpguest #top button[onclick="undo()"],.mpguest .rmp{display:none!important}
.mpon #top .mpst{font-weight:800;padding:0 6px}\n.mprd{margin:12px 0}.mprd button{display:block;width:100%;min-height:64px;font-weight:900!important;font-size:22px!important;line-height:1.15!important;letter-spacing:.5px;padding:16px!important;border-radius:16px!important;border:4px solid #0d5e2a!important;background:#1fa34a!important;color:#fff!important;box-shadow:0 6px 0 #0d5e2a,0 0 0 6px rgba(31,163,74,.25)!important;animation:mprdp 1.4s ease-in-out infinite}.mprd button.on{background:#e8f6ec!important;color:#0d5e2a!important;animation:none;box-shadow:0 3px 0 #0d5e2a!important}@keyframes mprdp{0%,100%{transform:scale(1)}50%{transform:scale(1.035)}}@media (prefers-reduced-motion:reduce){.mprd button{animation:none}}.mprd small{display:block;text-align:center;margin-top:6px}.mprd button{width:100%;font-size:18px;padding:10px}.mpvo{margin:8px 0}.mpvb{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:6px}.mpvb button{display:flex;justify-content:space-between;gap:6px;padding:8px}.mpvb button span{font-weight:900;opacity:.8}.mpvt{margin:6px 0}.mpvt span{display:inline-block;margin:2px 4px 2px 0;padding:2px 8px;border-radius:10px;background:rgba(128,128,128,.22);font-size:12px}.mpvt span.on{background:var(--ac,#2a8);color:var(--onac,#fff);font-weight:800}`;
    document.head.appendChild(st);
  }
  function dlg(html) { closeDlg(); const d = document.createElement('div'); d.className = 'mpd'; d.id = 'mpd'; d.innerHTML = '<div class="p">' + html + '</div>'; document.body.appendChild(d); return d; }
  function closeDlg() { const d = $q('#mpd'); if (d) d.remove(); }
  const rowsNm = () => [...document.querySelectorAll('#app .row')].filter(e => e.querySelector('.nm'));
  function rowOf(c) { const k = MP.slots.indexOf(c.cid); return k >= 0 ? rowsNm()[k] : null }
  const rowLook = r => ({ av: +r.querySelector('.avb').dataset.av, col: r.querySelector('.cl').value });
  function takenBy(except) { const av = [], col = []; rowsNm().forEach(r => { if (r === except || !r.querySelector('.nm').value.trim()) return; const l = rowLook(r); av.push(l.av); if (l.col) col.push(l.col) }); return { av, col } }
  const cname = i => { try { const n = COURSES[i].n; return n.replace(/\s+(Country Club|Golf Club|Golf Resort|Golf Course|Resort|Links)\b.*$/i, '') } catch (e) { return 'Course ' + (i + 1) } };
  const ncourses = () => { try { return COURSES.length } catch (e) { return 4 } };
  const hostVote = () => { const b = document.querySelector('.crb.on'); return b ? +b.dataset.c : 0 };
  function tally() { const t = Array(ncourses()).fill(0); t[hostVote()]++; Object.values(MP.clients).forEach(c => { if (Number.isInteger(c.vote) && c.vote >= 0 && c.vote < t.length) t[c.vote]++ }); return t }
  function winner() { const t = tally(), hv = hostVote(), mx = Math.max.apply(null, t); return t[hv] == mx ? hv : t.indexOf(mx) }
  function lobbyFor(c) { const r = rowOf(c); return { t: 'lobby', names: joinedList(), me: r ? rowLook(r) : null, taken: takenBy(r), ready: !!c.ready, mv: Number.isInteger(c.vote) ? c.vote : null } }   // vote counts are not sent: only the host sees them
  function bcastLobby() { Object.values(MP.clients).forEach(c => { if (c.on && c.w) c.w.send(lobbyFor(c)) }) }
  function setRowLook(r, av, col) { const b = r.querySelector('.avb'); b.dataset.av = av; b.innerHTML = AV.face(av); b.title = AV.name(av); r.querySelector('.cl').value = col || ''; try { clLock() } catch (e) { } }
  function onLook(c, m) {
    const r = rowOf(c); if (!r || MP.started) return; const t = takenBy(r), L = rowLook(r); let av = L.av, col = L.col;
    if (Number.isInteger(m.av) && m.av >= 0 && m.av < AV.L.length && !t.av.includes(m.av)) av = m.av;
    if (typeof m.col == 'string' && CL.some(x => x[1] == m.col) && !t.col.includes(m.col)) col = m.col;
    setRowLook(r, av, col); c.look = { av, col }; bcastLobby();
  }
  let lastLobbySig = '';
  setInterval(() => { try { if (MP.role == 'host' && !MP.started && S.ph == 'setup') { const sig = JSON.stringify(Object.values(MP.clients).map(c => lobbyFor(c))); if (sig != lastLobbySig) { lastLobbySig = sig; bcastLobby() } } } catch (e) { } }, 1500);
  function joinedList() { const l = [{ name: 'Host', on: true }]; Object.values(MP.clients).forEach(c => l.push({ name: c.name, on: c.on, r: !!c.ready })); return l; }

  const hostNames = () => joinedList().map(x => '<span class="' + (x.on ? '' : 'off') + '">📱 ' + esc(x.name) + (x.name == 'Host' && !x.r ? '' : (x.r ? ' ✅' : ' ⏳')) + '</span>').join('');
  function hostTally() { const t = tally(), w = winner(); return '<small>Course votes: </small>' + t.map((n, i) => '<span class="' + (i == w ? 'on' : '') + '">' + esc(cname(i)) + ' ' + n + '</span>').join('') }
  function updHostCard() { try { if (MP.role != 'host' || MP.started || S.ph != 'setup') return; const l = $q('#app .mpc .mpl'), v = $q('#mpvt'); if (l) l.innerHTML = hostNames(); if (v) v.innerHTML = hostTally() } catch (e) { } }
  document.addEventListener('click', e => { if (e.target.closest && e.target.closest('.crb')) setTimeout(() => { updHostCard(); if (MP.role == 'host') bcastLobby() }, 0) });
  function setupCard() {   // host-side card on the tee-up screen, and the guest lobby
    const app = $q('#app'); if (!app) return;
    if (MP.role == 'guest') { guestLobby(); return; }
    const old = $q('#app .mprj'); if (old) old.remove();
    const sv = !MP.role && readJoin();
    if (sv) { const r = $q('#app .rsm'); if (r) r.remove(); app.insertAdjacentHTML('afterbegin', '<div class="p mprj"><div class="big">📱 Game in progress</div><p>You were playing in room <b>' + esc(sv.code) + '</b> as <b>' + esc(sv.name) + '</b>.</p><button class="on" onclick="TTG_MP.rejoin()">Rejoin the game</button> <button onclick="TTG_MP.forget()">Forget it</button><div class="mpe" id="mprm"></div></div>'); if (!MP.autoTried) { MP.autoTried = true; setTimeout(() => { if (!MP.role) { const e = $q('#mprm'); if (e) e.textContent = 'Reconnecting to room ' + sv.code + '…'; MP.rejoin().then(x => { if (x && MP.role != 'guest' && !/no open seat|room is full/.test(x)) { MP.role = 'guest'; MP.code = sv.code; MP.myname = sv.name; MP.cid = sv.cid; autoRejoin() } }) } }, 500) } }   // rejoin by itself, and keep trying until the room is back
    else if (!MP.role) { const r = $q('#app .rsm'); let d = null; try { d = gameLoad() } catch (e) { } if (r && d && d.mp) { const p = r.querySelector('p'); if (p) p.insertAdjacentHTML('beforeend', '<br><small>Reopens room ' + esc(d.mp.code) + '. Friends reconnect on their own.</small>') } }
    let card = $q('#app .mpc'); if (card) card.remove();
    let h = '<div class="p mpc"><div class="big">📱 Play on separate devices</div>';
    if (MP.role == 'host') {
      const link = location.href.split('#')[0].split('?')[0] + '?join=' + MP.code;
      h += '<p>Share this code or link. Friends open the game, tap <b>Join a game</b> and type the code.</p><div class="mpcode">' + MP.code + '</div><p><small>' + esc(link) + '</small></p><p><button onclick="TTG_MP.copy()">Copy link</button><button onclick="TTG_MP.close()">Close room</button></p><div class="mpl">' + hostNames() + '</div><div class="mpvt" id="mpvt">' + hostTally() + '</div><p><small>' + esc(MP.info) + ' · version ' + MP.ver + '</small></p><p><small>Each friend takes the next free name slot below. Fill the rest yourself for anyone sharing your device. Everyone, you included, votes for a course: the course you pick below is your vote. Press Start when everyone is ready.</small></p>';
    } else {
      h += '<p>Everyone plays on their own phone or tablet. One person hosts, everyone else joins with a room code.</p><button class="on" id="mphost" onclick="TTG_MP.host()"' + (MP.opening ? ' disabled>⏳ Opening a room…' : '>Host a game') + '</button><button onclick="TTG_MP.joinDlg()">Join a game</button>';
    }
    app.insertAdjacentHTML('afterbegin', h + '<div class="mpe" id="mpe"></div></div>');
  }
  function guestLobby() {
    const app = $q('#app'); if (!app || MP.started || MP.role != 'guest') return;
    const saved = MP.connected ? '' : '<p class="mpe">Disconnected. <button class="on" onclick="TTG_MP.rejoin()">Reconnect</button></p>';
    app.innerHTML = '<div class="p mpc"><div class="big">📱 You are in room ' + esc(MP.code) + '</div><p>You are playing as <b>' + esc(MP.myname || '') + '</b>. Waiting for the host to start the round…</p><div class="mpl">' + (MP.names || []).map(x => '<span class="' + (x.on ? '' : 'off') + '">📱 ' + esc(x.name) + (x.name == 'Host' ? '' : (x.r ? ' ✅' : ' ⏳')) + '</span>').join('') + '</div>' + readyUI() + voteUI() + lookUI() + saved + '<p>' + (() => { const a = window.ACCTME && window.ACCTME(); return a ? '👤 Signed in as <b>' + esc(a.name) + '</b>: this round goes on your stats. <button onclick="ACCTOPEN(\'me\')">Change</button>' : '<button onclick="ACCTOPEN(\'me\')">👤 Sign in to keep your stats</button>' })() + '</p><p><button onclick="TTG_MP.leave()">Leave game</button></p></div>';
  }
  function readyUI() { return '<div class="mprd"><button type="button" class="' + (MP.rd ? 'on' : '') + '" onclick="TTG_MP.ready(' + (MP.rd ? 'false' : 'true') + ')">' + (MP.rd ? '✅ You\'re ready! (tap to undo)' : '✋ TAP HERE WHEN YOU\'RE READY') + '</button>' + (MP.rd ? '<small>Waiting for the host to start…</small>' : '<small>Pick your golfer and colour below, then tell the host you\'re ready.</small>') + '</div>' }
  function voteUI() {
    const n = ncourses(), v = MP.votes || []; let h = '<div class="mpvo"><b>Vote for the course</b><small> votes are secret: only the host sees them. Most votes wins, a tie goes to the host\'s pick</small><div class="mpvb">';
    for (let i = 0; i < n; i++) h += '<button type="button" class="' + (MP.mv === i ? 'on' : '') + '" onclick="TTG_MP.vote(' + i + ')">' + esc(cname(i)) + (MP.mv === i ? '<span>✓ your vote</span>' : '') + '</button>';
    return h + '</div></div>';
  }
  MP.ready = function (v) { if (MP.role != 'guest' || !MP.connected) return; MP.rd = !!v; MP.w.send({ t: 'ready', v: !!v }); guestLobby() };
  MP.vote = function (i) { if (MP.role != 'guest' || !MP.connected) return; MP.mv = i; const vv = (MP.votes || []).slice(); MP.w.send({ t: 'vote', c: i }); guestLobby() };
  function lookUI() {
    if (!MP.me || typeof AV == 'undefined') return ''; const tk = MP.taken || { av: [], col: [] }, me = MP.me;
    return '<div class="mplk"><b>Pick your golfer</b><div class="avg">' + AV.L.map((a, j) => '<button type="button" class="' + (me.av === j ? 'on' : '') + '" ' + (tk.av.includes(j) ? 'disabled title="Taken"' : '') + ' onclick="TTG_MP.look(\'av\',' + j + ')">' + AV.face(j) + '<span>' + esc(a.n) + (tk.av.includes(j) ? ' · taken' : '') + '</span></button>').join('') + '</div>'
      + '<b>Pick your ball color</b><small> first come, first served' + (me.col ? '' : ': you don\'t have one yet') + '</small><div class="mpsw">' + CL.map(c => '<button type="button" class="' + (me.col === c[1] ? 'on' : '') + '" ' + (tk.col.includes(c[1]) ? 'disabled' : '') + ' title="' + esc(c[0]) + (tk.col.includes(c[1]) ? ' (taken)' : '') + '" aria-label="' + esc(c[0]) + '" style="background:' + c[1] + '" onclick="TTG_MP.look(\'col\',\'' + c[1] + '\')"></button>').join('') + '</div></div>';
  }
  MP.look = function (k, v) { if (MP.role != 'guest' || !MP.connected) return; const me = Object.assign({}, MP.me || {}); me[k] = v; MP.me = me; MP.w.send({ t: 'look', av: me.av, col: me.col }); guestLobby() };
  function applyLobby() {
    rowsNm().forEach((r, k) => {
      const i = r.querySelector('.nm'), cid = MP.slots[k], c = cid && MP.clients[cid];
      if (c) { i.value = c.name; i.readOnly = true; i.title = 'Playing on their own device'; if (c.look) setRowLook(r, c.look.av, c.look.col) } else if (i.readOnly) { i.readOnly = false; i.value = ''; i.title = ''; const cl = r.querySelector('.cl'); if (cl) { cl.value = ''; try { clLock() } catch (e) { } } }   // a friend who left frees their colour
    });
  }
  function banner() {
    const app = $q('#app'); if (!app) return; app.querySelectorAll('.mpbn').forEach(e => e.remove());   // every old banner, so none doubles up
    app.classList.remove('mpwait'); document.documentElement.classList.toggle('mpon', !!MP.role); document.documentElement.classList.toggle('mpguest', MP.role == 'guest');
    if (MP.started && MP.hostMsg) app.insertAdjacentHTML('afterbegin', '<div class="mpbn">' + esc(MP.hostMsg) + '</div>');
    if (!MP.role || !MP.started || (S.ph != 'play')) return;
    const locked = !mine(), p = S.P[S.cur]; if (!p) return;
    if (locked && planIdx() != null) {   // you can plan your own next shot below; only SWING waits
      const cl = MP.clients[MP.owners[S.cur]];
      app.insertAdjacentHTML('afterbegin', '<div class="mpbn">⏳ Waiting for ' + esc(p.nm) + (cl ? ' (' + esc(cl.name) + ')' : '') + '… Plan your next shot below: pick your club, aim and tokens, and SWING when it is your turn.' + (MP.role == 'host' ? ' <button onclick="TTG_MP.takeover()">Take over this player</button>' : '') + '</div>');
    } else if (locked) {
      app.classList.add('mpwait');
      const cl = MP.clients[MP.owners[S.cur]], off = MP.role == 'host' && cl && !cl.on;
      app.insertAdjacentHTML('afterbegin', '<div class="mpbn">⏳ Waiting for ' + esc(p.nm) + (cl ? ' (' + esc(cl.name) + ')' : '') + (off ? ' — their device is offline' : '') + '…' + (MP.role == 'host' ? ' <button onclick="TTG_MP.takeover()">Take over this player</button>' : '') + '</div>');
    } else if (MP.pending) {
      app.classList.add('mpwait');
    }
  }
  /* ---------- plan your next shot (20 Dec 2026) ----------
     While someone else is playing, the swing card shows your own ball: pick a club, aim and tokens for your next shot. They are
     kept (on this device only) and ready when your turn comes; SWING stays grey until then. During someone's shot (dice, timing
     bar, ball flying) the card shows their shot as before. */
  let PLAN = null, lastSw = false;
  const pkey = i => { const p = S.P[i]; return S.h + '|' + i + '|' + p.st + '|' + p.x + ',' + p.y + '|' + p.path.length };
  function planIdx() {
    if (!MP.role || !MP.started || S.ph != 'play' || !S.P || !S.P[S.cur] || mine(S.cur) || MP.replay || dxBusy() || S.an) return null;
    let j = null, d = -1; S.P.forEach((p, i) => { if (MP.owners[i] === me() && !p.done) { const v = dist(p); if (v > d) { d = v; j = i } } }); return j;
  }
  MP.planIdx = planIdx;
  const planDef = j => { const p = S.P[j]; return { key: pkey(j), club: onTee(p) ? 0 : (dist(p) <= 2 && terr(S.h, p.x, p.y) == 'G' && !puttOff(p) ? 5 : 1), aim: 0, tok: [0, 0, 0, 0, 0], pk: 0 } };
  const planGet = k => ({ key: k, club: S.club, aim: S.aim, tok: (S.tok || [0, 0, 0, 0, 0]).slice(), pk: S.pk });
  const planPut = (P, i) => { const p = S.P[i]; S.club = P.club; S.aim = P.aim; S.tok = P.tok.map((v, k) => v && p.tk && p.tk[k] ? 1 : 0); S.pk = P.pk; S.pkKey = P.key };
  function withPlan(fn, self, args) { const j = MP.inPlan ? null : planIdx(); if (j == null) return fn.apply(self, args); const c = S.cur; MP.inPlan = true; MP.planRender = false; S.cur = j;
    try { return fn.apply(self, args) } finally { S.cur = c; MP.inPlan = false; if (MP.planRender) { MP.planRender = false; render() } } }
  // the card's own buttons work on your ball while you plan
  { const m0 = window.map; if (typeof m0 == 'function') window.map = function () { if (MP.inPlan) return; return m0.apply(this, arguments) } }   // the map always shows the player who is playing
  ['aimSnap', 'auto', 'aimStep', 'tokTog'].forEach(n => { const f = window[n]; if (typeof f == 'function') window[n] = function () { return withPlan(f, this, arguments) } });
  function planMark() {
    const a = $q('#app'); if (!a) return; const sw = a.querySelector('button[onclick="swing()"]');
    if (sw) { sw.disabled = true; sw.classList.remove('rdy'); sw.classList.add('mpplw'); sw.textContent = '⏳ Waiting for ' + S.P[S.cur].nm }
    a.querySelectorAll('.cadb').forEach(b => { b.disabled = true; b.title = 'Ask the caddy when it is your turn' });
    const w = a.querySelector('.swb .who'); if (w && !w.querySelector('.mppl')) w.insertAdjacentHTML('afterbegin', '<span class="mppl">Your next shot:</span>');
  }
  const render_plan = render;
  render = function () {
    if (MP.inPlan) { MP.planRender = true; return }   // a button on the planning card: drawn once the card's ball is put back
    const j = planIdx();
    if (j == null) {
      lastSw = false;
      if (PLAN && S.ph == 'play' && S.P && S.P[S.cur] && mine(S.cur) && !MP.replay && !dxBusy() && !S.an) { if (PLAN.key == pkey(S.cur)) planPut(PLAN, S.cur); PLAN = null }   // your turn: the shot you planned is ready
      else if (PLAN && S.ph != 'play') PLAN = null;
      return render_plan.apply(this, arguments);
    }
    const k = pkey(j);
    if (!PLAN || PLAN.key != k) { PLAN = planDef(j); planPut(PLAN, j) } else if (!lastSw) planPut(PLAN, j);   // back from someone's shot: your plan as you left it
    S.pkKey = k;
    const c = S.cur, t0 = (typeof GS != 'undefined' && GS.pop) ? GS.pop.turn : null; MP.inPlan = true; S.cur = j; if (t0 != null) GS.pop.turn = false;
    try { render_plan.apply(this, arguments) } finally { S.cur = c; MP.inPlan = false; MP.planRender = false; if (t0 != null) GS.pop.turn = t0; PLAN = planGet(k); lastSw = true }
    try { map() } catch (e) { }
    try { banner(); planMark() } catch (e) { }
  };
  const render_mp = render;
  render = function () {
    // the "your turn" card is only for the player whose turn it is
    let t0, quiet = false; try { quiet = MP.role && MP.started && S.ph == 'play' && !mine(S.cur) && typeof GS != 'undefined' && GS.pop; if (quiet) { t0 = GS.pop.turn; GS.pop.turn = false } } catch (e) { quiet = false }
    try { render_mp.apply(this, arguments) } finally { if (quiet) GS.pop.turn = t0 }
    try {
      css();
      if (S.ph == 'setup') {
        try { window.tmClear && window.tmClear() } catch (e) { }
        if (MP.role && MP.started) { MP.started = false; MP.rd = false; MP.mv = null; Object.values(MP.clients).forEach(c => { c.ready = false; c.vote = null }); if (MP.role == 'host') { bcast({ t: 'home' }); bcastLobby() } }
        if (MP.role == 'host') { setupCard(); applyLobby() } else setupCard();
      } else banner();
      roomPill();
    } catch (e) { console.error(e) }
  };
  const gs0 = window.gameSave;
  window.gameSave = function () {
    if (MP.role == 'guest') return;
    const r = gs0 && gs0.apply(this, arguments);
    if (MP.role == 'host' && MP.started) { try { const d = JSON.parse(localStorage.getItem(SAVEK) || 'null'); if (d) { d.mp = { code: MP.code, owners: MP.owners, took: MP.took || {}, n: MP.n, clients: Object.values(MP.clients).map(c => ({ cid: c.cid, name: c.name })) }; localStorage.setItem(SAVEK, JSON.stringify(d)) } } catch (e) { } }
    return r;
  };
  const gr0 = window.gameResume;
  window.gameResume = function () { let d = null; try { d = gameLoad() } catch (e) { } const r = gr0.apply(this, arguments); if (d && d.mp && !MP.role) restoreHost(d.mp); return r };
  async function reopen(code) {   // (re)open the room under the same code, so everyone's devices find it again by themselves
    MP.reopening = true;
    try {
      for (let i = 0; i < 80 && MP.role == 'host' && MP.code == code; i++) {
        try { MP.srv = await MP.net.host(code, onConn); MP.info = 'Direct: ready · Relay: ' + (MP.relayUp ? MP.relayUp + ' of 3 servers connected' : 'not connected (this network blocks it)'); MP.hostMsg = 'Room ' + code + ' is open again. Friends reconnect on their own.'; banner(); roomPill(); setTimeout(() => { MP.hostMsg = ''; try { banner() } catch (e) { } }, 6000); return true }
        catch (e) {
          if (e && e.type == 'in-use') { MP.hostMsg = 'Room ' + code + ' is already open on another device or tab. Close it there, then tap the room button and Reopen room.'; try { banner() } catch (x) { } return false }
          MP.hostMsg = 'Reopening room ' + code + '… (' + (i + 1) + ') your friends will reconnect on their own.'; try { banner() } catch (x) { }
          await new Promise(r => setTimeout(r, 3000));
        }
      }
      MP.hostMsg = 'Could not reopen room ' + code + '. Check your connection, then tap the room button and Reopen room.'; try { banner() } catch (e) { } return false;
    } finally { MP.reopening = false }
  }
  MP.reopen = async function () { if (MP.role != 'host' || MP.reopening) return; closeDlg(); try { MP.srv && MP.srv.close() } catch (e) { } Object.values(MP.clients).forEach(c => { c.on = false; try { c.w && c.w.close() } catch (e) { } c.w = null }); MP.hostMsg = 'Reopening room ' + MP.code + '…'; banner(); await new Promise(r => setTimeout(r, 1500)); reopen(MP.code) };
  async function restoreHost(mp) {
    MP.code = mp.code; MP.role = 'host'; MP.owners = mp.owners || []; MP.took = mp.took || {}; MP.n = mp.n || 0; MP.clients = {}; MP.slots = []; MP.started = true; MP.seq = 0; MP.relayUp = 0;
    (mp.clients || []).forEach(c => { MP.clients[c.cid] = { cid: c.cid, name: c.name, on: false, w: null } });
    MP.hostMsg = 'Reopening room ' + mp.code + '… your friends will reconnect on their own.'; try { banner() } catch (e) { }
    await reopen(mp.code);
  }

  /* shot-result card: everyone sees it; only the player who just shot gets the buttons, and it closes for all when they choose */
  const resPop0 = window.resPop;
  window.resPop = function () {
    let h = resPop0.apply(this, arguments);
    if (!MP.role || !MP.started) return h;
    if (mine(S.last)) return h.replace('onclick="S.res=null;render()"', 'onclick="TTG_MP.resDone()"');
    // someone else's shot: no mulligan button here, and Close only hides the card on this device (it never holds up the game)
    return h.replace(/<button class="mub"[\s\S]*?<\/button>/, '').replace('onclick="S.res=null;render()">Continue', 'onclick="S.res=null;render()">Close');
  };
  MP.resDone = function () {
    S.res = null;
    if (MP.role == 'host') bcast({ t: 'resdone' }); else if (MP.role == 'guest' && MP.connected) MP.w.send({ t: 'req', name: 'resdone' });
    render();
  };

  /* ---------- room button: always shows the room code, and opens the room panel ---------- */
  function roomPill() {
    let b = $q('#mppill'); if (!MP.role || !MP.code) { if (b) b.remove(); return }
    if (!b) { b = document.createElement('button'); b.id = 'mppill'; b.type = 'button'; b.onclick = () => MP.room(); document.body.appendChild(b) }
    const cl = Object.values(MP.clients), on = cl.filter(c => c.on).length;
    b.className = MP.role == 'guest' && !MP.connected ? 'off' : '';
    b.textContent = '📱 Room ' + MP.code + (MP.role == 'host' ? ' · ' + (on + 1) + '/' + (cl.length + 1) + ' online' : MP.connected ? '' : ' · reconnecting');
  }
  setInterval(() => { try { roomPill() } catch (e) { } }, 2000);
  MP.room = function () {
    css(); const link = location.href.split('#')[0].split('?')[0] + '?join=' + MP.code;
    if (MP.role == 'host') {
      const cl = Object.values(MP.clients);
      dlg('<div class="big">📱 Room</div><div class="mpcode">' + MP.code + '</div><p><small>' + esc(link) + '</small></p><p><button onclick="TTG_MP.copy()">Copy link</button></p>'
        + '<div class="mpl"><span>📱 Host (you)</span>' + cl.map(c => '<span class="' + (c.on ? '' : 'off') + '">📱 ' + esc(c.name) + (c.on ? '' : ' · offline') + '</span>').join('') + '</div>'
        + (() => { if (!MP.started || !(S.ph == 'play' || S.ph == 'holedone') || S.P.length < 2) return ''; const b = []; S.P.forEach((p, i) => { const o = MP.owners[i]; if (o && o != 'host' && MP.clients[o]) b.push('<button onclick="TTG_MP.dlgClose();rmAsk(' + i + ')">✕ Remove ' + esc(p.nm) + '</button>') }); return b.length ? '<p class="mprm"><small>Take a friend\'s player out of this round (they can keep watching):</small><br>' + b.join('') + '</p>' : '' })()
        + '<p><small>Friends who drop out reconnect by themselves. If someone\'s screen looks wrong, use Fix everyone\'s screen. If everyone is stuck, use Reopen room: it keeps the same code and everyone comes back on their own.</small></p>'
        + '<p><button onclick="TTG_MP.fixAll()">Fix everyone\'s screen</button><button onclick="TTG_MP.reopen()">Reopen room</button></p><div class="mpe" id="mpe"></div><button onclick="TTG_MP.dlgClose()">Done</button> <button class="mpx" onclick="TTG_MP.quit()">🚪 Close room</button><p><small>' + esc(MP.info) + ' · version ' + MP.ver + '</small></p>');
    } else {
      dlg('<div class="big">📱 Room</div><div class="mpcode">' + MP.code + '</div><p>' + (MP.connected ? 'Connected to the host as <b>' + esc(MP.myname || '') + '</b>.' : 'Not connected. Trying again by itself…') + '</p>'
        + '<p><button onclick="TTG_MP.fixMe()">Reconnect page</button>' + (MP.connected ? '' : '<button class="on" onclick="TTG_MP.dlgClose();TTG_MP.rejoin()">Reconnect now</button>') + '</p><button onclick="TTG_MP.dlgClose()">Done</button> <button class="mpx" onclick="TTG_MP.quit()">🚪 Leave room</button><p><small>version ' + MP.ver + '</small></p>');
    }
  };
  /* Close room (host) / Leave room (guest), from the room button, with one "are you sure" */
  MP.quit = function (sure) {
    const host = MP.role == 'host', mid = MP.started && S.ph != 'setup';
    if (!sure) { const d = $q('#mpd .p'); if (!d) return; d.innerHTML = '<div class="big">' + (host ? '🚪 Close the room?' : '🚪 Leave the room?') + '</div><p>' + (host ? (mid ? 'Everyone else is disconnected. Your round carries on here on this device, and you can play the other players\' turns yourself.' : 'Everyone who joined is disconnected.') : (mid ? 'You leave this round. The host can carry on without you.' : 'You leave the room.')) + '</p><button class="on" style="background:#b3261e;border-color:#b3261e;color:#fff" onclick="TTG_MP.quit(1)">' + (host ? 'Close room' : 'Leave room') + '</button> <button onclick="TTG_MP.room()">Cancel</button>'; return }
    closeDlg(); if (host) MP.close(); else MP.leave(); try { roomPill() } catch (e) { }
  };
  MP.fixAll = function () { if (MP.role != 'host' || !MP.started) return closeDlg(); Object.values(MP.clients).forEach(c => sendTo(c, { t: 'snap', snap: snapAll(), force: 1, n: MP.seq })); const e = $q('#mpe'); if (e) e.textContent = 'Sent the current game to everyone.'; setTimeout(closeDlg, 900) };
  MP.fixMe = function () { closeDlg(); if (MP.role != 'guest') return; if (!MP.connected) { MP.rejoin(); return } if (!MP.started) return; MP.lastRs = 0; resync() };

  /* ---------- host ---------- */
  const randCode = () => { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; let s = ''; for (let i = 0; i < 4; i++)s += A[Math.floor(Math.random() * A.length)]; return s };
  window.VZOUT = msg => { if (MP.role == 'host' && MP.started) bcast(msg) };
  window.RECOUT = msg => { if (MP.role == 'host') bcast(msg) };   // records and career achievements from the round just sent
  const okAcct = a => a && typeof a == 'object' && /^[a-z0-9]{2,20}$/.test(a.key || '') && typeof a.name == 'string' ? { key: a.key, name: clean(a.name), token: /^[0-9a-f]{32}$/.test(a.token || '') ? a.token : null } : null;
  MP.acctChanged = function () { const a = window.ACCTME && window.ACCTME(); if (MP.role == 'guest' && MP.connected && MP.w) MP.w.send({ t: 'req', name: 'acct', args: [a] }); try { if (MP.role == 'guest' && !MP.started) guestLobby() } catch (e) { } };   // the host's visitors go to everyone (24 Dec 2026)
  function bcast(m, except) { Object.values(MP.clients).forEach(c => { if (c.on && c.w && c.cid != except) c.w.send(m) }) }
  const sendTo = (c, m) => { if (c.on && c.w) c.w.send(m) };
  MP.host = async function () {
    if (MP.role || MP.opening) return;
    MP.opening = true; MP.relayUp = 0;
    { const b = $q('#mphost'); if (b) { b.disabled = true; b.textContent = '⏳ Opening a room…' } const el = $q('#mpe'); if (el) el.textContent = 'Opening a room. This takes a few seconds.' }
    try {
      for (let tries = 0; tries < 5; tries++) {
        const code = randCode();
        try { MP.srv = await MP.net.host(code, onConn, true); MP.code = code; break } catch (e) { if (!(e && (e.type == 'unavailable-id' || e.type == 'in-use'))) throw e }
      }
      if (!MP.code) throw new Error('Could not open a room. Try again.');
      MP.info = 'Direct: ' + (MP.directUp === false ? 'not available' : 'ready') + ' · Relay: ' + (MP.relayUp ? 'connected' : 'connecting'); MP.role = 'host'; MP.owners = []; MP.clients = {}; MP.slots = []; MP.started = false; MP.opening = false; S.ph == 'setup' && render();
    } catch (e) { MP.opening = false; const b = $q('#mphost'); if (b) { b.disabled = false; b.textContent = 'Host a game' } const el = $q('#mpe'); if (el) el.textContent = (e && e.message) || 'Could not open a room.'; }
    finally { MP.opening = false }
  };
  MP.close = function () { try { MP.srv && MP.srv.close() } catch (e) { } try { const d = JSON.parse(localStorage.getItem(SAVEK) || 'null'); if (d && d.mp) { delete d.mp; localStorage.setItem(SAVEK, JSON.stringify(d)) } } catch (e) { } MP.tmWait = null; MP.tmIn = {}; Object.values(MP.clients).forEach(c => { try { c.w.send({ t: 'bye', why: 'The host closed the room.' }); c.w.close() } catch (e) { } }); MP.role = null; MP.clients = {}; MP.slots = []; MP.owners = []; MP.started = false; MP.code = ''; document.documentElement.classList.remove('mpon', 'mpguest'); const a = $q('#app'); if (a) a.classList.remove('mpwait'); render(); roomPill() };
  MP.copy = function () { const link = location.href.split('#')[0].split('?')[0] + '?join=' + MP.code; try { navigator.clipboard.writeText(link); const el = $q('#mpe'); if (el) el.textContent = 'Link copied.' } catch (e) { } };
  function onConn(w) {
    w.onmsg = m => { try { const c = w._cl; if (c && c.w === w) { c.seen = Date.now(); if (!c.on) { c.on = true; S.ph == 'setup' ? setupCard() : banner(); roomPill() } } hostMsg(w, m) } catch (e) { console.error(e) } };
    w.onclose = () => { const c = w._cl; if (!c || c.w !== w) return; c.on = false; c.off = Date.now(); bcastLobby(); S.ph == 'setup' ? setupCard() : banner(); roomPill() };
  }
  function hostMsg(w, m) {
    if (!m || typeof m != 'object') return;
    if (m.t == 'hello') return onHello(w, m);
    const c = w._cl; if (!c || c.w !== w) return;   // an old connection that was replaced
    if (m.t == 'hb') return;
    if (m.t == 'oos') { MP.hostMsg = c.name + "'s screen was out of step, so it refreshed itself."; banner(); setTimeout(() => { MP.hostMsg = ''; try { banner() } catch (e) { } }, 6000); return }
    if (m.t == 'req') return onReq(c, m);
    if (m.t == 'look') return onLook(c, m);
    if (m.t == 'ready') { if (MP.started) return; c.ready = !!m.v; MP.warn = null; bcastLobby(); updHostCard(); return }
    if (m.t == 'vote') { if (MP.started) return; const i = m.c | 0; if (i >= 0 && i < ncourses()) { c.vote = i; bcastLobby(); updHostCard() } return }
  }
  function onHello(w, m) {
    let name = clean(m.name) || 'Player', c = null;
    const bump = old => { if (old && old !== w) { try { old.send({ t: 'bye', dup: 1, why: 'You opened the game on another device or tab, so this one was disconnected.' }) } catch (e) { } setTimeout(() => { try { old.close() } catch (e) { } }, 300) } };   // only that one old screen is let go, never the room
    if (m.cid && MP.clients[m.cid]) { c = MP.clients[m.cid]; bump(c.w); c.w = w; c.on = true; c.off = 0; if (MP.started) giveBack(c.cid) }
    else if (MP.started) {
      const took = MP.took || {}, free = j => took[j] ? !(MP.clients[took[j]] && MP.clients[took[j]].on) : MP.owners[j] != 'host' && !(MP.clients[MP.owners[j]] && MP.clients[MP.owners[j]].on);
      let i = S.P.findIndex((p, j) => p.nm.toLowerCase() == name.toLowerCase() && free(j));
      if (i < 0) i = S.P.findIndex((p, j) => p.nm.toLowerCase() == name.toLowerCase() && MP.owners[j] != 'host' && !took[j]);   // the same person on a new device takes their seat over
      if (i < 0) { w.send({ t: 'deny', why: 'That round has already started and there is no open seat under the name "' + name + '".' }); return }
      const old = took[i] || MP.owners[i]; c = MP.clients[old] || { cid: old, name: S.P[i].nm }; bump(c.w); c.w = w; c.on = true; MP.clients[c.cid] = c; giveBack(c.cid);
    } else {
      if (Object.keys(MP.clients).length >= 5) { w.send({ t: 'deny', why: 'This room is full (6 players).' }); return }
      const cid = 'c' + (++MP.n); name = uniqName(name); c = { cid, name, on: true, w };
      const rows = rowsNm(); let k = -1; for (let j = 1; j < Math.max(rows.length, 6); j++) { if (!MP.slots[j]) { k = j; break } }
      if (k < 0) { w.send({ t: 'deny', why: 'This room is full.' }); return }
      MP.slots[k] = cid; MP.clients[cid] = c;
    }
    w._cl = c; c.w = w; c.seen = Date.now(); if (okAcct(m.acct)) c.acct = okAcct(m.acct);   // a friend signed in on their own phone
    w.send({ t: 'welcome', cid: c.cid, name: c.name, started: MP.started });
    if (MP.started) { w.send({ t: 'begin', snap: snapAll(), names: joinedList(), n: MP.seq }); try { const v = window.VZNOW && window.VZNOW(); if (v) w.send(v) } catch (e) { } }
    bcastLobby();
    if (S.ph == 'setup') { applyLobby(); setupCard() } else banner();
  }
  function onReq(c, m) {
    if (!MP.started || !c) return;
    if (m.name == 'resync') { sendTo(c, { t: 'snap', snap: snapAll(), force: 1, n: MP.seq }); return }
    if (m.name == 'resdone') { if (MP.owners[S.last] == c.cid && S.res) { S.res = null; bcast({ t: 'resdone' }, c.cid); render() } return }
    if (m.name == 'next') { if (S.ph == 'holedone') { MP.force = true; try { window.next() } finally { MP.force = false } } return }
    if (m.name == 'shot') {   // a guest started this shot on their own device (23 Dec 2026): replay it with the same dice; the timing result follows
      MP.shots = MP.shots || {}; MP.shotR = MP.shotR || {};
      if (MP.shots[m.id]) { sendTo(c, { t: 'shotok', id: m.id }); return }   // already started: the guest is resending because our answer was slow
      if (m.prev && !MP.shots[m.prev]) return;   // the shot before it has not arrived yet; the guest keeps resending, in order
      if (S.ph != 'play' || MP.owners[S.cur] != c.cid || m.key !== tmKey()) { sendTo(c, { t: 'shotok', id: m.id }); sendTo(c, { t: 'snap', snap: snapAll(), force: 1, clr: 1, n: MP.seq }); return }   // out of step: put their screen right
      if (dxBusy() || S.an || MP.hb) { if (!m.wq) { m.wq = 1; idle().then(() => { m.wq = 0; onReq(c, m) }) } return }
      MP.shots[m.id] = { key: m.key, n: 0 }; sendTo(c, { t: 'shotok', id: m.id });
      const x = m.ctx || {}; S.club = Math.max(0, Math.min(5, x.club | 0)); S.aim = x.aim | 0; S.tok = (Array.isArray(x.tok) ? x.tok : [0, 0, 0, 0, 0]).slice(0, 5).map(v => v ? 1 : 0); S.pk = 1; lastSw = false;
      const rolls = shotRolls(m.rolls); MP.shots[m.id].n = rolls.length; MP.gkey = m.key; MP.tmIn = {};
      window.MPQ = rolls.slice(); MP.hb = (MP.hb || 0) + 1; MP.replay = true; let r;
      try { r = window.swing() } catch (e) { console.error(e) } finally { MP.replay = false }
      bcast({ t: 'act', name: 'swing', args: [], rolls, ctx: x, tms: window.TMS, n: ++MP.seq, self: c.cid, gkey: m.key });
      if (MP.shotR[m.id]) { const q = MP.shotR[m.id]; delete MP.shotR[m.id]; shotResult(m.id, q) }   // its result came first
      Promise.resolve(r).then(() => idle()).then(() => { window.MPQ = null; if (MP.gkey === m.key) MP.gkey = null; bcast({ t: 'snap', snap: snapAll(), n: ++MP.seq, shot: m.id }); MP.hb--; }, () => { MP.hb-- });
      return;
    }
    if (m.name == 'shotres') {   // where the guest's dot stopped (and any dice rolled after it)
      MP.shots = MP.shots || {}; MP.shotR = MP.shotR || {}; sendTo(c, { t: 'shotresok', id: m.id });
      if (!MP.shots[m.id]) { MP.shotR[m.id] = m; return } if (MP.shots[m.id].done) return; shotResult(m.id, m); return;
    }
    if (m.name == 'swing') {
      if (S.ph != 'play' || MP.owners[S.cur] != c.cid) return;
      if (dxBusy() || S.an) { const cur = S.cur, st = (S.P[cur] || {}).st; idle().then(() => { if (S.cur == cur && (S.P[cur] || {}).st == st) onReq(c, m) }); return }
      const x = m.ctx || {}; S.club = x.club | 0; S.aim = x.aim | 0; S.tok = (x.tok || [0, 0, 0, 0, 0]).map(v => v ? 1 : 0); S.pk = 1; lastSw = false; MP.force = true; try { window.swing() } finally { MP.force = false } return;
    }
    if (m.name == 'home') { if (S.ph != 'setup') window.goClubhouse(); return }
    if (m.name == 'tm') { if (MP.owners[S.cur] == c.cid) tmTake(m.key, m.r); return }
    if (m.name == 'acct') { c.acct = okAcct((m.args || [])[0]); return }
    if (m.name == 'mull') { const i = +(m.args || [])[0]; if (MP.owners[i] == c.cid) { MP.force = true; try { window.mull(i) } finally { MP.force = false } } }
    if (m.name == 'caddy') { const i = +(m.args || [])[0]; if (MP.owners[i] == c.cid && typeof window.caddy == 'function') { MP.force = true; try { window.caddy(i) } finally { MP.force = false } } }
  }
  MP.takeover = function () { if (MP.role != 'host' || !MP.started) return; const was = MP.owners[S.cur]; if (was && was != 'host') { MP.took = MP.took || {}; MP.took[S.cur] = was } MP.owners[S.cur] = 'host'; bcast({ t: 'owners', owners: MP.owners }); try { gameSave() } catch (e) { } render() };
  // a friend the host took over for comes back: they get their player back
  function giveBack(cid) { let n = 0; Object.keys(MP.took || {}).forEach(k => { if (MP.took[k] === cid) { MP.owners[+k] = cid; delete MP.took[k]; n++ } }); if (n) { bcast({ t: 'owners', owners: MP.owners }); try { gameSave() } catch (e) { } } return n }

  /* the host can undo the last shot for everyone, and remove a player from the round; friends can't do either */
  function hostFix(fn) { const f = window[fn]; if (typeof f != 'function') return; window[fn] = function () {
    if (MP.role == 'guest') return;
    if (MP.role != 'host' || !MP.started || MP.replay) return f.apply(this, arguments);
    if (S.an || dxBusy()) { if (fn == 'removePlayer') f.apply(this, arguments); return }   // mid-shot: the game queues the removal and comes back through here once the shot is done
    const before = S.P.length, args = [...arguments], r = f.apply(this, args);
    if (fn == 'removePlayer' && r && S.P.length < before) {
      const i = +args[0], gone = MP.owners[i], fix = j => j > i ? j - 1 : j; MP.owners.splice(i, 1);
      const t = {}; Object.keys(MP.took || {}).forEach(k => { const j = +k; if (j != i) t[fix(j)] = MP.took[k] }); MP.took = t;
      const still = gone && gone != 'host' && (MP.owners.includes(gone) || Object.values(MP.took).includes(gone));
      bcast({ t: 'owners', owners: MP.owners, removed: still ? null : gone });
    }
    if (fn == 'undo' || r) { bcast({ t: 'snap', snap: snapAll(), force: 1, clr: 1, n: ++MP.seq }); try { gameSave() } catch (e) { } try { render() } catch (e) { } }
    return r;
  } }
  hostFix('undo'); hostFix('removePlayer');

  const shotRolls = a => (Array.isArray(a) ? a : []).filter(v => Number.isInteger(v) && v >= 1 && v <= 20).slice(0, 24);
  function shotResult(id, m) { const s = MP.shots[id]; if (!s || s.done) return; s.done = 1; const all = shotRolls(m.rolls);
    if (all.length > s.n) window.MPQ = (window.MPQ || []).concat(all.slice(s.n));   // dice rolled after the timing bar, in the same order
    tmTake(s.key, m.tm ? m.tm : { sq: 0, g: 'Perfect', pos: 50 }) }
  /* host: wrap the actions that change the game, so every shot is broadcast with its dice */
  function hostWrap(name, ok) {
    const f = window[name];
    window[name] = function () {
      if (MP.role != 'host' || !MP.started || MP.replay) return f.apply(this, arguments);
      const g = ok.apply(null, arguments); if (g === 2) return f.apply(this, arguments); if (!g) return;
      const args = [...arguments], ctx = ctxNow(); window.MPL = []; MP.hb = (MP.hb || 0) + 1;
      let r; try { r = f.apply(this, args) } finally {
        const rolls = (window.MPL || []).slice(); window.MPL = null;
        bcast({ t: 'act', name, args, rolls, ctx, tms: window.TMS, n: ++MP.seq });
      }
      Promise.resolve(r).then(() => idle(name == 'next' ? () => S.ph != 'holedone' : null)).then(() => { bcast({ t: 'snap', snap: snapAll(), n: ++MP.seq }); MP.hb--; }, () => { MP.hb-- });
      return r;
    };
  }
  hostWrap('swing', () => S.ph != 'play' ? 0 : !S.pk ? (MP.force || mine() ? 2 : 0) : dxBusy() ? 0 : (MP.force || mine()) ? 1 : 0);
  hostWrap('mull', i => MP.force || mine(i));
  hostWrap('next', () => S.ph == 'holedone');
  if (typeof window.caddy == 'function') hostWrap('caddy', i => MP.force || mine(i));   // asking the caddy uses up that player's caddy for the hole, so everyone sees it

  const setup0 = window.setup;
  window.setup = function () {
    if (MP.role != 'host') return setup0.apply(this, arguments);
    const rows = rowsNm().map((r, k) => [capWords(r.querySelector('.nm').value.trim().replace(/[<>&"]/g, '')), k]).filter(x => x[0]);
    const owners = rows.map(x => MP.slots[x[1]] && MP.clients[MP.slots[x[1]]] ? MP.slots[x[1]] : 'host');
    const wait = Object.values(MP.clients).filter(c => c.on && !c.ready).map(c => c.name);
    if (wait.length && !MP.warn) { MP.warn = wait.join(', '); const e = $q('#mpe'); if (e) e.textContent = MP.warn + (wait.length > 1 ? " aren't" : " isn't") + ' ready yet. Tap Start again to begin anyway.'; setTimeout(() => { MP.warn = null }, 15000); return }
    MP.warn = null;
    const tl = tally(), win = winner(), hv0 = hostVote();
    if (win != hv0) { document.querySelectorAll('.crb').forEach(b => b.classList.toggle('on', +b.dataset.c === win)) }
    // the host's note lists the vote counts; guests are only told which course won
    MP.voteNote = Object.keys(MP.clients).length ? cname(win) + ' won the course vote (' + tl.map((n, i) => cname(i) + ' ' + n).filter((_, i) => tl[i]).join(', ') + ')' : '';
    setup0.apply(this, arguments);
    if (S.ph == 'setup' && !dxBusy()) return;   // refused (for example duplicate names)
    idle(() => S.ph == 'play').then(() => { if (S.ph != 'play') return; MP.owners = owners; MP.started = true; MP.seq = 0; bcast({ t: 'begin', snap: snapAll(), names: joinedList(), n: MP.seq, note: MP.voteNote ? 'Playing ' + cname(win) + '.' : '' }); if (MP.voteNote) { MP.hostMsg = MP.voteNote; setTimeout(() => { MP.hostMsg = ''; try { banner() } catch (e) { } }, 7000) } render() });
  };

  setInterval(() => { try {
    if (MP.role != 'host') return; const now = Date.now(); let ch = false;
    if (document.visibilityState == 'visible' && now - (MP.awake || 0) > 8000) Object.values(MP.clients).forEach(c => { if (c.on && c.w && now - (c.seen || now) > 30000) { c.on = false; ch = true } });   // nothing heard for 30 s: shown as offline until it speaks again (not while this screen has been asleep)
    if (!MP.started) Object.values(MP.clients).forEach(c => { if (!c.on && c.off && now - c.off > 90000) { const k = MP.slots.indexOf(c.cid); if (k >= 0) MP.slots[k] = null; delete MP.clients[c.cid]; ch = true; if (S.ph == 'setup') { applyLobby(); setupCard() } bcastLobby() } });   // gone from the lobby for 90 s: their place is freed
    if (ch) { S.ph == 'setup' ? (updHostCard(), applyLobby()) : banner(); roomPill() }
    bcast(MP.started ? { t: 'hb', n: MP.seq, cur: S.cur, h: S.h, ph: S.ph } : { t: 'hb' });
  } catch (e) { } }, 4000);
  const hash = str => { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) } return h >>> 0 };
  setInterval(() => { try { if (MP.role == 'host' && MP.started && !MP.hb && !S.an && !dxBusy() && S.ph != 'setup') bcast({ t: 'ver', n: MP.seq, h: hash(JSON.stringify(snapS())) }) } catch (e) { } }, 5000);

  /* ---------- timing bar (20 Dec 2026) ----------
     The player whose shot it is stops the dot on their own device (it stops by itself after 20 s). A guest sends the result to the host,
     the host sends it to everyone else, and everyone else sees where the dot stopped. If the guest never answers, the host's game
     stops the dot at a random place. Results are matched to the shot by hole, player and stroke. */
  MP.tmIn = {}; MP.tmWait = null;
  window.TMSKIP = function () { if (MP.role == 'host' && MP.tmWait) { const f = MP.tmWait.f; MP.tmWait = null; f(null) } };   // the host removed the shooter: stop waiting, the shot finishes by itself
  const tmKey = () => S.h + ':' + S.cur + ':' + ((S.P[S.cur] || {}).st | 0);
  const tmOk = r => r && typeof r == 'object' && r.mull ? { mull: 1, sq: 0, g: 'Mulligan', pos: 50 } : r && typeof r == 'object' && Number.isInteger(r.sq) && Math.abs(r.sq) <= 6 ? { sq: r.sq, g: ['Perfect', 'Good', 'Early', 'Late'].includes(r.g) ? r.g : (r.sq ? (r.sq < 0 ? 'Early' : 'Late') : 'Perfect'), pos: Math.max(0, Math.min(100, +r.pos || 50)) } : null;
  function tmTake(key, r) { r = tmOk(r); if (!r || typeof key != 'string') return; if (MP.tmWait && MP.tmWait.key == key) { const f = MP.tmWait.f; MP.tmWait = null; f(r) } else MP.tmIn = { [key]: r } }
  function tmFor(key, ms) {
    if (MP.tmIn[key]) { const r = MP.tmIn[key]; MP.tmIn = {}; return Promise.resolve(r) }
    return new Promise(res => { const t = setTimeout(() => { if (MP.tmWait && MP.tmWait.key == key) MP.tmWait = null; res(null) }, ms); MP.tmWait = { key, f: r => { clearTimeout(t); res(r) } } });
  }
  window.TMNET = async function (K, f) {
    if (!MP.role || !MP.started) return f.bar();
    const key = tmKey();
    if (mine()) {
      const r = await f.bar({ limit: 20000 });
      if (MP.rec && MP.rec.key === key) { MP.rec.tm = r; return r }   // a shot played on this guest's device: the result goes with that shot
      if (MP.role == 'host') bcast({ t: 'tm', key, r }); else if (MP.connected) MP.w.send({ t: 'req', name: 'tm', key, r });
      return r;
    }
    const w = f.watch();
    const lg = MP.gkey === key;   // the shooter is playing on their own device: their real result is on its way, however slow the signal
    let r = await tmFor(key, MP.role == 'host' ? (lg ? 125000 : 26000) : (lg ? 130000 : 32000));
    if (!r && MP.role == 'host') r = tmOk(f.auto());
    if (MP.role == 'host') bcast({ t: 'tm', key, r }, MP.owners[S.cur]);
    await w.show(r);
    return r || { sq: 0, g: 'Perfect', pos: 50 };   // a guest that heard nothing: the host's next update puts the ball where it really went
  };

  /* Return to Clubhouse from a guest's device: the host ends the round for everyone */
  { const ch0 = window.clubhouse; window.clubhouse = function () { if (MP.role == 'guest' && MP.started && S.ph != 'end') { S.cf = 0; if (MP.connected) MP.w.send({ t: 'req', name: 'home' }); render(); return } return ch0.apply(this, arguments) } }

  /* ---------- guest ---------- */
  MP.joinDlg = function (code) {
    css(); let sv = {}; try { sv = JSON.parse(localStorage.getItem(SAVEJ) || '{}') } catch (e) { }
    dlg('<div class="big">Join a game</div><small>Room code from the host</small><input id="mpc" class="mpcin" maxlength="4" autocapitalize="characters" autocomplete="off" value="' + esc(code || '') + '"><small>Your name</small><input id="mpn" maxlength="14" autocomplete="off" value="' + esc(sv.name || ((window.ACCTME && window.ACCTME()) || {}).name || '') + '"><div class="mpe" id="mpje"></div><button class="on" onclick="TTG_MP.join()">Join</button><button onclick="TTG_MP.dlgClose()">Cancel</button><p><small>version ' + MP.ver + '</small></p>');
    const i = $q('#mpc'); if (i) { i.addEventListener('input', () => { i.value = i.value.toUpperCase().replace(/[^A-Z]/g, '') }); setTimeout(() => (code ? $q('#mpn') : i).focus(), 50) }
  };
  MP.dlgClose = closeDlg;
  MP.join = async function (code, name) {
    code = (code || ($q('#mpc') || {}).value || '').toUpperCase().trim(); name = clean(name || ($q('#mpn') || {}).value);
    const err = t => { const e = $q('#mpje'); if (e) e.textContent = t; };
    if (code.length != 4) return err('Enter the 4-letter room code.'); if (!name) return err('Enter your name.');
    err('Connecting…');
    if (MP.rjP || MP.joining) return; MP.joining = true;
    try { await connect(code, name, null); closeDlg() } catch (e) { err((e && e.message) || 'Could not connect.') } finally { MP.joining = false }
  };
  function connect(code, name, cid) {
    return new Promise(async (ok, no) => {
      let w; try { w = await MP.net.join(code) } catch (e) { return no(e) }
      let done = false;
      w.onmsg = m => { try { if (MP.w !== w) return; if (m && m.t == 'welcome' && !done) { done = true; ok() } if (m && m.t == 'deny' && !done) { done = true; MP.role = null; MP.connected = false; MP.w = null; try { w.close() } catch (e) { } no(new Error(m.why)); return } guestMsg(w, m) } catch (e) { console.error(e) } };
      w.onclose = () => { if (MP.w !== w) return; MP.connected = false; if (!done) { done = true; no(new Error('Connection closed.')) } if (S.ph == 'setup' || !MP.started) guestLobby(); else bannerOff(); autoRejoin() };
      { const ow = MP.w; MP.w = null; if (ow && ow !== w) try { ow.close() } catch (e) { } }   // the old link (if any) is dropped before the new one says hello
      MP.w = w; MP.code = code; MP.myname = name; MP.role = 'guest'; MP.connected = true; MP.heard = Date.now();
      try { localStorage.setItem(SAVEJ, JSON.stringify({ code, name, cid: cid || MP.cid || '', t: Date.now() })) } catch (e) { }
      w.send({ t: 'hello', name, cid: cid || MP.cid || '', acct: (window.ACCTME && window.ACCTME()) || null });
      setTimeout(() => { if (!done) { done = true; no(new Error('The host did not answer.')) } }, 12000);
    });
  }
  MP.rejoin = function () {
    if (MP.rjP) return MP.rjP;
    if (MP.role == 'guest' && MP.connected && MP.w) return Promise.resolve('');
    MP.rjP = rejoin0().finally(() => { MP.rjP = null }); return MP.rjP;
  };
  const rejoin0 = async function () {
    let sv = {}; try { sv = JSON.parse(localStorage.getItem(SAVEJ) || '{}') } catch (e) { } if (!sv.code) return 'nothing saved';
    const el = $q('#mprm'); if (el) el.textContent = 'Connecting…';
    try { await connect(sv.code, sv.name, sv.cid || MP.cid); if (el) el.textContent = ''; return '' } catch (e) { MP.connected = false; const a = $q('#mprm') || $q('#app .mpe'); if (a) a.textContent = e.message; return e.message || 'failed' }
  };
  function autoRejoin() {   // keeps trying for as long as this page is open, so when the host's room comes back everyone finds it
    if (MP.rj || MP.role != 'guest') return; MP.rj = true;
    (async () => { for (let i = 0; MP.role == 'guest' && !MP.connected; i++) { await new Promise(r => { MP.rjWake = r; setTimeout(r, i ? Math.min(10000, 2000 + i * 1000) : 1200) }); if (MP.role != 'guest' || MP.connected) break; const e = await MP.rejoin(); if (!e) break; if (/no open seat|room is full|nothing saved/.test(e)) break; if (/No game with that code/.test(e)) { MP.gone = MP.gone || Date.now(); if (Date.now() - MP.gone > 180000) { MP.gone = 0; const a = $q('#mprm') || $q('#app .mpe'); if (a) a.textContent = 'Room ' + MP.code + ' is not open any more. Tap Reconnect if the host opens it again.'; break } } else MP.gone = 0 } MP.rj = false })();
  }
  setInterval(() => { try {
    if (MP.role != 'guest') return;
    if (MP.connected && MP.w) { MP.w.send({ t: 'hb' }); if (document.visibilityState == 'visible' && Date.now() - (MP.heard || Date.now()) > 30000) { const w = MP.w; MP.heard = Date.now(); try { w.close() } catch (e) { } if (MP.w === w && w.onclose) w.onclose() } }   // the host has gone quiet: drop the dead link and reconnect
  } catch (e) { } }, 4000);
  function turnCheck(m) {   // the host's heartbeat says whose turn it is; if this screen disagrees, fetch the official state, and if that keeps failing, refresh the page
    if (!MP.started || m.n == null || MP.busy || MP.q.length || S.an || dxBusy() || MP.owns.length || m.n !== MP.lastN) { MP.tm = 0; return }
    if (S.cur === m.cur && S.h === m.h && S.ph === m.ph) { MP.tm = 0; return }
    if (++MP.tm < 2) return; MP.tm = 0;
    const now = Date.now(); MP.rsl = (MP.rsl || []).filter(t => now - t < 90000); MP.rsl.push(now);
    if (MP.rsl.length > 3) { try { MP.w.send({ t: 'oos' }); sessionStorage.setItem('ttg_mp_auto', '1') } catch (e) { } setTimeout(() => location.reload(), 400); return }
    MP.lastRs = 0; resync();
  }
  const readJoin = () => { try { const d = JSON.parse(localStorage.getItem(SAVEJ) || 'null'); return d && d.code && Date.now() - d.t < 432e5 ? d : null } catch (e) { return null } };
  MP.forget = function () { try { localStorage.removeItem(SAVEJ) } catch (e) { } render() };
  MP.leave = function () { try { MP.w && MP.w.send({ t: 'bye' }) } catch (e) { } const ow = MP.w; MP.w = null; setTimeout(() => { try { ow && ow.close() } catch (e) { } }, 150); MP.role = null; MP.connected = false; MP.started = false; MP.code = ''; MP.q.length = 0; MP.busy = false; MP.replay = false; window.MPQ = null; MP.pending = false; MP.tmIn = {}; MP.tmWait = null; MP.gen = (MP.gen || 0) + 1; if (MP.rjWake) try { MP.rjWake() } catch (e) { } try { localStorage.removeItem(SAVEJ) } catch (e) { } document.documentElement.classList.remove('mpon', 'mpguest'); S.ph = 'setup'; render(); };
  function bannerOff() { const app = $q('#app'); if (!app) return; const o = $q('#app .mpbn'); if (o) o.remove(); app.classList.add('mpwait'); app.insertAdjacentHTML('afterbegin', '<div class="mpbn">⚠ Disconnected from the host. <button class="on" onclick="TTG_MP.rejoin()">Reconnect</button></div>') }
  function guestMsg(w, m) {
    if (!m || typeof m != 'object') return;
    MP.heard = Date.now();
    if (m.t == 'hb') { turnCheck(m); return }
    if (m.t == 'tm') { tmTake(m.key, m.r); return }
    if (m.t == 'recs') { try { window.RECIN && window.RECIN(m) } catch (e) { } return }
    if (m.t == 'vz' || m.t == 'vzs') { try { window.VZIN && window.VZIN(m) } catch (e) { } return }
    if (m.t == 'home') { shotsClear(); if (S.ph != 'setup') { MP.gen = (MP.gen || 0) + 1; MP.q.length = 0; MP.busy = false; window.MPQ = null; MP.replay = false; MP.pending = false; MP.tmIn = {}; window.goClubhouse() } return }   // the round was ended: everyone back to the clubhouse
    if (m.t == 'welcome') { MP.cid = m.cid; MP.myname = m.name; try { localStorage.setItem(SAVEJ, JSON.stringify({ code: MP.code, name: m.name, cid: m.cid, t: Date.now() })) } catch (e) { } if (!m.started && S.ph != 'setup') { S.ph = 'setup'; render() } else if (S.ph == 'setup') guestLobby(); return }
    if (m.t == 'lobby') { MP.names = m.names || []; MP.me = m.me || MP.me; MP.taken = m.taken || { av: [], col: [] }; MP.rd = !!m.ready; MP.mv = Number.isInteger(m.mv) ? m.mv : null; MP.votes = m.votes || []; if (MP.started && S.ph == 'end') { MP.started = false; S.ph = 'setup'; render() } else if (!MP.started) guestLobby(); return }
    if (m.t == 'owners') { MP.owners = m.owners || []; if (m.removed && m.removed === MP.cid) MP.hostMsg = 'The host removed your player from this round. You can keep watching.'; if (MP.started) render(); return }
    if (m.t == 'bye') { if (m.dup) MP.autoTried = true;   /* opened somewhere else: the rejoin card waits for a tap, so two screens don't keep taking turns */ MP.connected = false; MP.role = null; MP.started = false; { const ow = MP.w; MP.w = null; try { ow && ow.close() } catch (e) { } } MP.q.length = 0; MP.busy = false; MP.replay = false; window.MPQ = null; MP.pending = false; if (!m.dup) try { localStorage.removeItem(SAVEJ) } catch (e) { } S.ph = 'setup'; render(); const a = $q('#app'); if (a) a.insertAdjacentHTML('afterbegin', '<div class="mpbn">' + esc(m.why || 'The host left.') + '</div>'); return }
    if (m.t == 'ver') {
      if (MP.busy && Date.now() - (MP.busySince || 0) > 45000) { MP.mm = 0; MP.lastRs = 0; resync(); return }   // something has been stuck for too long: fetch the official state
      if (MP.busy || MP.q.length || S.an || dxBusy() || MP.owns.length || !MP.started) { MP.mm = 0; return }
      const bad = m.n !== MP.lastN || hash(JSON.stringify(snapS())) !== m.h;
      if (bad) { if (++MP.mm >= 2) { MP.mm = 0; resync() } } else MP.mm = 0; return;
    }
    if (m.t == 'shotok') { const o = MP.owns.find(o => o.id === m.id); if (o) o.ok = 1; return }
    if (m.t == 'shotresok') { const o = MP.owns.find(o => o.id === m.id); if (o) o.rok = 1; return }
    if (m.t == 'snap' && m.force) { shotsClear(); MP.gkey = null; MP.tmIn = {}; MP.gen = (MP.gen || 0) + 1; MP.busy = false; MP.q.length = 0; window.MPQ = null; MP.replay = false; S.an = null; if (m.clr) { S.res = null; window.CADPOP = null; S.pk = 0 } MP.lastN = m.n; MP.pending = false; applySnap(m.snap, false); banner(); return }
    if ((m.t == 'act' || m.t == 'snap') && MP.started) { if (MP.lastN != null && m.n !== MP.lastN + 1) resync(); MP.lastN = m.n }
    if (m.t == 'begin') MP.lastN = m.n;
    if (m.t == 'begin' || m.t == 'act' || m.t == 'snap' || m.t == 'resdone') { MP.q.push(m); drain() }
  }
  function resync() { if (!MP.w || !MP.connected || Date.now() - (MP.lastRs || 0) < 4000) return; MP.lastRs = Date.now(); MP.w.send({ t: 'req', name: 'resync' }) }
  const upTo = (p, ms) => Promise.race([Promise.resolve(p), new Promise(r => setTimeout(r, ms))]);
  async function drain() {
    if (MP.busy) return; MP.busy = true; MP.busySince = Date.now(); const gen = MP.gen = (MP.gen || 0) + 1;
    try {
      while (MP.q.length && gen === MP.gen) {
        const m = MP.q.shift();
        if (m.t == 'begin') { applySnap(m.snap, true); MP.names = m.names || MP.names; MP.started = true; { const fresh = S.P.every(p => !p.st); S.intro = fresh ? 1 : 0; S.pop = fresh ? 1 : 0 } S.cf = 0; S.pk = 0; S.tok = [0, 0, 0, 0, 0]; S.club = 0; S.aim = 0; S.an = null; if (!Array.isArray(S.hist)) S.hist = []; clr(); if (m.note) { MP.hostMsg = m.note; setTimeout(() => { MP.hostMsg = ''; try { banner() } catch (e) { } }, 7000) } render() }
        else if (m.t == 'act') {
          if (!MP.started) continue; MP.pending = false;
          if (m.self && m.self === MP.cid) continue;   // our own shot, already played on this device
          MP.gkey = m.gkey || null;
          if (!Array.isArray(S.hist)) S.hist = [];
          if (typeof window.tmHost == 'function') window.tmHost(m.tms); if (m.name == 'swing') { const x = m.ctx || {}; S.club = x.club | 0; S.aim = x.aim | 0; S.tok = (x.tok || [0, 0, 0, 0, 0]).slice(); S.pk = 1; lastSw = false }
          window.MPQ = (m.rolls || []).slice(); MP.replay = true; let r;
          try { r = window[m.name].apply(null, m.args || []) } catch (e) { console.error(e) } finally { MP.replay = false }
          try { await upTo(r, 30000) } catch (e) { }
          if (gen !== MP.gen) return;
          await idle(m.name == 'next' ? () => S.ph != 'holedone' : null); window.MPQ = null;
        }
        else if (m.t == 'snap') { await idle(); if (gen !== MP.gen) return; MP.gkey = null;
          if (MP.owns.length) { const i = MP.owns.findIndex(o => o.id === m.shot); if (i < 0) continue; const last = i === MP.owns.length - 1; MP.owns.splice(0, i + 1).forEach(o => clearTimeout(o.tt)); if (!last) continue }   // this screen is ahead: only the update after our latest shot counts
          applySnap(m.snap, false) }
        else if (m.t == 'resdone') { await idle(); if (gen !== MP.gen) return; if (S.res) { S.res = null; render() } }
        MP.busySince = Date.now();
      }
    } finally { if (gen === MP.gen) { MP.busy = false; window.MPQ = null } }
  }
  function applySnap(d, full) {
    if (!d || !d.S) return;
    MP.owners = d.owners || MP.owners;
    if (full) { useCourse(d.course || 0) }
    (d.wind || []).forEach((w, i) => { if (H[i] && w) { H[i][2] = w[0]; H[i][3] = w[1] } });
    Object.keys(COL).forEach(k => delete COL[k]); Object.assign(COL, d.COL || {});
    if (!full && JSON.stringify(snapS()) === JSON.stringify(d.S)) { banner(); return }   // already identical
    if (!full) MP.fixes = (MP.fixes || 0) + 1;
    const r0 = S.res, l0 = S.last, h0 = S.h;
    const keepPlan = planIdx() != null && lastSw ? { club: S.club, aim: S.aim, tok: (S.tok || []).slice(), pk: S.pk, pkKey: S.pkKey } : null;   // planning your next shot: an update from the host never replaces it
    Object.assign(S, d.S); if (keepPlan) Object.assign(S, keepPlan); S.an = null; S.res = r0 && S.last === l0 && S.h === h0 ? r0 : null; if (!Array.isArray(S.tok)) S.tok = [0, 0, 0, 0, 0]; if (!Array.isArray(S.hist)) S.hist = []; if (!full) render();
  }
  /* what a guest's controls send instead of acting locally */
  function guestWrap(name, build) {
    const f = window[name];
    window[name] = function () {
      if (MP.role != 'guest' || !MP.started || MP.replay || MP.solo) return f.apply(this, arguments);
      const m = build.apply(null, arguments); if (!m || !MP.connected) return;
      MP.pending = true; clearTimeout(MP.pt); MP.pt = setTimeout(() => { MP.pending = false; banner() }, 8000); MP.w.send({ t: 'req', name, args: m.args || [], ctx: m.ctx }); banner();
    };
  }
  guestWrap('swing', () => (S.ph == 'play' && S.pk && mine() && !MP.pending) ? { ctx: ctxNow() } : null);
  guestWrap('mull', i => (mine(i) && !MP.pending) ? { args: [i] } : null);
  /* ---------- the shooter's own device plays the shot (23 Dec 2026) ----------
     A guest's SWING no longer waits for the host: dice, timing bar and result all happen on the guest's device straight away.
     The dice go to the host at once (so everyone watches the shot as before); where the dot stopped follows the moment it stops.
     Both are resent until the host confirms, and each shot names the one before it, so the host always replays them in order.
     A weak signal only delays what the others see, never the shooter's own timing, and the host never guesses the result. */
  MP.owns = MP.owns || []; MP.rec = null;
  { const g = window.swing; window.swing = function () {
      if (MP.role != 'guest' || !MP.started || MP.replay || MP.solo) return g.apply(this, arguments);
      if (!(S.ph == 'play' && S.pk && mine() && !MP.pending)) return g.apply(this, arguments);
      if (MP.rec || MP.waitSw) return;
      const busy = () => MP.busy || MP.q.length || S.an || dxBusy();
      if (busy()) { MP.waitSw = 1; const t0 = Date.now(), a = arguments; (function w() { if (!busy() || Date.now() - t0 > 20000) { MP.waitSw = 0; if (!busy() && S.ph == 'play' && S.pk && mine()) window.swing.apply(null, a); return } setTimeout(w, 80) })(); return }   // the last update is still being shown: start the moment it ends
      const last = MP.owns[MP.owns.length - 1], o = { key: tmKey(), id: (MP.cid || 'g') + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), prev: last ? last.id : null, ctx: ctxNow(), tm: null, t0: Date.now() };
      MP.owns.push(o); MP.rec = o; window.MPL = []; let r; MP.solo = true; try { r = g.apply(this, arguments) } finally { MP.solo = false }
      o.msg = { t: 'req', name: 'shot', key: o.key, id: o.id, prev: o.prev, ctx: o.ctx, rolls: (window.MPL || []).slice() }; shotTick(o);   // the dice are rolled: send them now
      Promise.resolve(r).then(() => shotDoneHere(o), () => shotDoneHere(o)); return r } }
  function shotDoneHere(o) { if (MP.rec === o) MP.rec = null; const all = (window.MPL || []).slice(); window.MPL = null; o.res = { t: 'req', name: 'shotres', id: o.id, tm: o.tm, rolls: all }; shotTick(o) }   // send the result the moment the dot stops
  function shotTick(o) { clearTimeout(o.tt); if (!MP.owns.includes(o) || (o.ok && o.rok)) return; if (Date.now() - o.t0 > 150000) { shotsClear(); MP.lastRs = 0; resync(); return }
    if (MP.connected && MP.w) { try { const i = MP.owns.indexOf(o), b = MP.owns[i - 1]; if (b && !b.ok && b.msg) MP.w.send(b.msg); if (!o.ok) MP.w.send(o.msg); if (o.res && !o.rok) MP.w.send(o.res) } catch (e) { } }
    o.tt = setTimeout(() => shotTick(o), 2500) }
  function shotsClear() { MP.owns.forEach(o => clearTimeout(o.tt)); MP.owns = []; MP.rec = null; window.MPL = null }
  guestWrap('next', () => S.ph == 'holedone' ? {} : null);
  if (typeof window.caddy == 'function') guestWrap('caddy', i => (mine(i) && !MP.pending) ? { args: [i] } : null);

  document.addEventListener('visibilitychange', () => { try { if (document.visibilityState != 'visible') return; const now = Date.now();
    if (MP.role == 'host') { MP.awake = now; Object.values(MP.clients).forEach(c => { if (c.on) c.seen = now }); bcast(MP.started ? { t: 'hb', n: MP.seq, cur: S.cur, h: S.h, ph: S.ph } : { t: 'hb' }); return }   // this screen was asleep: say hello straight away, and don't count the sleep against anyone
    if (MP.role != 'guest') return; if (MP.connected) { MP.heard = now; try { MP.w.send({ t: 'hb' }) } catch (e) { } if (MP.started) { MP.lastRs = 0; resync() } } else if (MP.rjWake) MP.rjWake(); else autoRejoin() } catch (e) { } });   // phone woken up: check in straight away

  /* a shared link like ...?join=ABCD opens the join box once. The code is then taken out of the address, so refreshing,
     or a bookmark or home-screen icon made afterwards, opens the normal start screen; and a code that has already been
     offered on this device is never offered again (for an old bookmark that still carries it). */
  try {
    const q = new URLSearchParams(location.search), c = (q.get('join') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    if (q.has('join')) { try { q.delete('join'); const rest = q.toString(); history.replaceState(history.state, '', location.pathname + (rest ? '?' + rest : '') + location.hash) } catch (e) { } }
    if (c) {
      const SEENK = 'ttg_join_seen'; let seen = []; try { seen = JSON.parse(localStorage.getItem(SEENK) || '[]') } catch (e) { }
      if (!Array.isArray(seen) || !seen.includes(c)) {
        try { localStorage.setItem(SEENK, JSON.stringify([c].concat(Array.isArray(seen) ? seen : []).slice(0, 30))) } catch (e) { }
        setTimeout(() => { if (S.ph == 'setup' && !MP.role) MP.joinDlg(c) }, 600);
      }
    }
  } catch (e) { }
  try { if (S.ph == 'setup') render() } catch (e) { }
})();
