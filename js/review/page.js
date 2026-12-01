/*
 * Review: the 3D lap viewer page (#screen-review).
 *
 *   IST.Review.open({ pick, demo, files })   show the page; optionally open the
 *                                            file picker, load the demo, or load files
 *   IST.Review.close()
 *
 * Layout: header, then the 3D stage (WebGL canvas + a 2D overlay, overlay.js,
 * with the Layers drawer folded into its right edge), the lanes box, the
 * trace strip, and a side column
 * with the lap list and the values at the cursor. One cursor (an index on
 * the reference lap's distance grid) is shared by the stage, the traces and
 * the readout. The 3D view also keeps it fractional (cursorF) so playback and
 * following cameras move smoothly between metres. Cars sit where each lap
 * was at the reference's time at the cursor, so their spacing is the gap.
 *
 * Loaded sessions stay in memory while the app is open, so leaving and
 * coming back keeps them. Telemetry is never saved or uploaded. With the Map
 * option on, each session's track is looked up (mapdata.js: where the track
 * is goes to OpenStreetMap and Esri) for the true centreline and satellite
 * ground; until then, or if nothing is found, the track is estimated from
 * the laps.
 *
 * The lanes box picks which trace lanes show; the Layers drawer (L) picks
 * the 3D line colour, the fence and the event markers. Both remember their
 * choices in this browser (localStorage, per viewer); the drawer always
 * starts closed.
 */
(function () {
  'use strict';
  const U = IST.util, h = U.h, Th = IST.Theme, M = IST.Review.M3;
  const Cmp = IST.Review.Compare, Tr = IST.Review.Traces, Ly = IST.Review.Layers, Vs = IST.Review.Versus, Fo = IST.Review.Focus;
  const COLORS = Th.laps;
  const MAX_LAPS = COLORS.length;
  const ACCEPT = '.ibt,.ld,.ldx,.csv,.tsv,.txt';
  const COARSE_HIDE = 350, COARSE_SHOW = 450; // m from the camera to what it looks at

  const state = {
    sessions: [], laps: [], refId: null, sel: [], errors: [], warnings: [],
    opts: { inputs: 'all', lean: false, cars: true, exag: 1, map: true, paint: 'balance', fence: 'inputs', absTint: true, attScale: 1, motion: 1, wheels: true, passthru: true, cardGhost: true, cardArc: true, cardCue: true, gripCard: true,
      markers: new Set(['lock', 'off', 'spin', 'kerb', 'us', 'os']) },
    lanes: { on: new Set(['speed', 'delta', 'throttle', 'brake', 'steer', 'gear']), picks: [], tyreMode: 'temp', tyreBand: 'avg', abs: true, labels: {}, folded: false },
    drawer: false,
    condOpen: false,
    cursor: -1, cursorF: -1, camMode: 'orbit', playing: false, playT: 0, rate: 1, loading: null,
    partialsOpen: new Set(), // sessions whose partials footer is unfolded
    solo: null, // a lap shown on its own for now, ticks and reference left as they are
    mode: null, // 'one' or 'vs' once picked; null follows how many drivers are loaded
    names: {}, // driver key -> name typed over the file's
    mapFolded: false, // the track map hidden (M)
    lapsTab: 'laps', coachScope: 'laps', // the Laps panel's tab, and the laps the Coaching tab reads
    stint: null, // { sessions } from the folder watch's Stint mode: the latest stint, coached against the reference
  };
  // ------------------------------------------------------- remembered choices
  const LANES_KEY = 'ist.review.lanes', LAYERS_KEY = 'ist.review.layers';
  // files the player marked wet by hand, for sources with no weather (a Garage 61 site download)
  const WET_KEY = 'ist.review.wet';
  const wetMarks = () => {
    try {
      return new Set(JSON.parse(localStorage.getItem(WET_KEY) || '[]'));
    } catch (e) {
      return new Set();
    }
  };
  function markWet(file, on) {
    const m = wetMarks();
    on ? m.add(file) : m.delete(file);
    try {
      localStorage.setItem(WET_KEY, JSON.stringify([...m].slice(-200)));
    } catch (e) { /* private window: the mark lasts until reload */ }
  }
  function restore() {
    try {
      const l = JSON.parse(localStorage.getItem(LANES_KEY) || 'null');
      if (l) {
        if (Array.isArray(l.on)) state.lanes.on = new Set(l.on);
        if (Array.isArray(l.picks)) state.lanes.picks = l.picks.filter((p) => Tr.PICKS[p]);
        ['tyreMode', 'tyreBand', 'abs', 'folded'].forEach((k) => l[k] != null && (state.lanes[k] = l[k]));
      }
      const o = JSON.parse(localStorage.getItem(LAYERS_KEY) || 'null');
      if (o) {
        // (Passthru became default on in v2: a choice saved before then is the old default, not a pick)
        ['lean', 'cars', 'exag', 'map', 'paint', 'fence', 'absTint', 'attScale', 'motion', 'wheels', 'cardGhost', 'cardArc', 'cardCue', 'gripCard'].concat(o.v >= 2 ? ['passthru'] : []).forEach((k) => o[k] != null && (state.opts[k] = o[k]));
        if (o.mapFolded != null) state.mapFolded = !!o.mapFolded;
        if (Array.isArray(o.markers)) state.opts.markers = new Set(o.markers);
      }
    } catch (e) {
      /* private window or blocked storage: defaults */
    }
  }
  function saveLanes() {
    try {
      const l = state.lanes;
      localStorage.setItem(LANES_KEY, JSON.stringify({ on: [...l.on], picks: l.picks, tyreMode: l.tyreMode, tyreBand: l.tyreBand, abs: l.abs, folded: l.folded }));
    } catch (e) {
      /* not kept */
    }
  }
  function saveLayers() {
    try {
      const o = state.opts;
      localStorage.setItem(LAYERS_KEY, JSON.stringify({ v: 2, lean: o.lean, cars: o.cars, exag: o.exag, map: o.map, paint: o.paint, fence: o.fence, absTint: o.absTint, attScale: o.attScale, motion: o.motion, wheels: o.wheels, passthru: o.passthru, cardGhost: o.cardGhost, cardArc: o.cardArc, cardCue: o.cardCue, gripCard: o.gripCard, markers: [...o.markers], mapFolded: state.mapFolded }));
    } catch (e) {
      /* not kept */
    }
  }
  restore();
  const markerOn = (k) => state.opts.markers.has(k);
  /** Event kinds the 3D view marks, from the marker toggles. */
  const markerKinds = () => new Set([].concat(...Ly.MARKERS.filter((m) => m.kinds && markerOn(m.key)).map((m) => m.kinds)));
  const hasCh = (cmp, k) => cmp.laps.some((L) => L[k]);
  /** Attitude arrows asked for and drawable (needs body velocities). */
  const attitudeOn = () => markerOn('attitude') && !!(V && V.cmp) && hasCh(V.cmp, 'vx') && hasCh(V.cmp, 'vy');

  let V = null; // live view (GL, camera, traces, DOM refs) while the page is open
  let originRef = null;
  const root = () => document.getElementById('screen-review');

  // ---------------------------------------------------------------- loading
  const picker = () => {
    const input = h('input', { type: 'file', multiple: true, accept: ACCEPT, class: 'hidden' });
    input.addEventListener('change', () => input.files.length && loadFiles(input.files));
    document.body.append(input);
    input.click();
    setTimeout(() => input.remove(), 60000);
  };

  // bumped by Clear and Done: a load still reading when either happens is dropped when it
  // finishes, so it can't reappear (or ask about another track) on a page that moved on
  let loadGen = 0, loadSeq = 0;
  async function loadFiles(files, stint) {
    state.undo = null;
    const gen = loadGen, seq = ++loadSeq;
    state.loading = { p: 0, label: 'Starting' };
    render();
    let res;
    try {
      res = await IST.Telemetry.load(files, (p, label) => {
        if (gen !== loadGen || seq !== loadSeq) return;
        state.loading = { p, label };
        updateProgress();
      });
    } catch (e) {
      res = { sessions: [], errors: [{ file: 'Telemetry', message: (e && e.message) || String(e) }] };
    }
    if (gen !== loadGen) return;
    // files added while these were still reading: the bar stays up until the last load ends
    if (seq === loadSeq) state.loading = null;
    res.errors.forEach((e) => state.errors.push(e));
    // a file with no usable lap is reported, not kept: an empty session would otherwise
    // set the track for the analysis and turn every later file into a "different track"
    const usable = res.sessions.filter((s) => {
      if (s.laps.length) return true;
      state.errors.push({ file: s.file, message: 'No laps to show: the recording is too short, or has no lap or distance channel.' });
      return false;
    });
    // the same file again (Try a demo twice, or re-opening one) would only double its laps
    const seen = new Set(state.sessions.map(sessionKey));
    const dups = [];
    const fresh = usable.filter((s) => {
      const k = sessionKey(s);
      if (seen.has(k)) return dups.push(s.file), false;
      seen.add(k);
      return true;
    });
    // one track per analysis: laps from another circuit can't share a distance grid or a map
    const base = state.sessions[0] || fresh[0];
    const other = fresh.filter((s) => !sameTrack(s, base));
    const before = drivers().length;
    fresh.forEach(keepHeights);
    const added = fresh.filter((s) => sameTrack(s, base));
    added.forEach(addSession);
    findHeights();
    if (before < 2 && drivers().length > 1 && !state.mode) pickRival();
    if (stint && added.length) {
      // a new stint replaces the last one; the reference set before it stays
      state.stint = { sessions: added };
      state.lapsTab = 'coach';
      state.coachScope = 'stint';
    }
    render();
    if (stint && added.length) {
      const n = stintLaps().length;
      flash(n ? 'Stint loaded: ' + n + (n === 1 ? ' lap' : ' laps') + ' against the reference' : 'Stint loaded: no complete laps in it');
    }
    if (dups.length) flash('Already loaded: ' + dups.join(', '));
    if (other.length) askNewSession(other);
  }
  /** What makes two loads the same recording: the file name and every lap time. */
  const sessionKey = (s) => s.file + '|' + s.laps.map((l) => Math.round(l.time * 1000)).join(',');

  const sameTrack = (a, b) => IST.Telemetry.lib().sameTrack(a, b);
  const trackLabel = (s) => (s.meta.track || 'an unnamed track') + (s.trackLen ? ' (' + (s.trackLen / 1000).toFixed(2) + ' km)' : '');

  /** Files from another track: offer a fresh analysis with them, or leave them out. */
  function askNewSession(other) {
    const group = other.filter((s) => sameTrack(s, other[0]));
    const cur = state.sessions[0];
    const App = IST.App;
    const names = group.map((s) => s.file).join(', ');
    const fresh = () => {
      App.closeModal();
      clearAll();
      group.forEach(addSession);
      findHeights();
      render();
    };
    App.openModal(h('div', null,
      h('h2', null, 'Different track'),
      h('p', null, h('b', null, names), ' ' + (group.length > 1 ? 'are' : 'is') + ' from ' + trackLabel(group[0]) + ', but the laps loaded now are from ' + trackLabel(cur) + '.'),
      h('p', { class: 'muted' }, 'Laps can only be compared on the same track and layout. Start a new analysis with the new file' + (group.length > 1 ? 's' : '') + ', or keep the current laps and leave ' + (group.length > 1 ? 'them' : 'it') + ' out.'),
      other.length > group.length ? h('p', { class: 'muted small' }, (other.length - group.length) + ' more file(s) from yet another track were left out.') : null,
      h('div', { class: 'modal-actions' },
        h('button', { class: 'btn primary', onclick: fresh }, 'Start new analysis'),
        h('button', { class: 'btn', onclick: () => App.closeModal() }, 'Keep current laps'))));
  }

  function addSession(s) {
    // line GPS sessions up on the first one's origin
    if (s.origin) {
      if (!originRef) originRef = s.origin;
      else {
        const kx = 6371008.8 * (Math.PI / 180) * Math.cos((originRef.lat * Math.PI) / 180), ky = 6371008.8 * (Math.PI / 180);
        const dx = (s.origin.lon - originRef.lon) * kx, dy = (s.origin.lat - originRef.lat) * ky;
        s.laps.forEach((l) => {
          for (let i = 0; i < l.n; i++) {
            l.x[i] += dx;
            l.y[i] += dy;
          }
        });
      }
    }
    const si = state.sessions.length;
    state.sessions.push(s);
    s.warnings.forEach((w) => state.warnings.push(s.file + ': ' + w));
    s.laps.forEach((l, k) => state.laps.push({ id: si + ':' + k, s, lap: l }));
    findMap(s);
    if (state.opts.map) findCorners(s);
    // pick the fastest full lap as the reference, and the next fastest to compare
    // (and swap a partial reference for a complete lap once one arrives)
    const cur = state.refId && byId(state.refId);
    if (!cur || !complete(cur.lap)) {
      const full = state.laps.filter((x) => complete(x.lap)).sort((a, b) => a.lap.time - b.lap.time);
      if (cur && !full.length) return;
      const any = full.length ? full : state.laps.slice().sort((a, b) => b.lap.len - a.lap.len);
      if (any[0]) {
        state.refId = any[0].id;
        state.sel = [any[0].id].concat(full[1] ? [full[1].id] : []);
      }
    }
  }

  /** A file with real heights saves its track's profile in this browser (in its own frame, so before addSession). */
  function keepHeights(s) {
    const E = IST.Review.Elevation;
    if (s.posSource !== 'gps' || !E.has(s)) return;
    s.elev = 'file';
    E.save(E.profile(s, s.origin));
  }
  /** GPS laps with no heights: a saved .ibt profile of the track, else approximate terrain (Map on or off). */
  function findHeights() {
    const E = IST.Review.Elevation, o = originRef;
    let changed = false;
    state.sessions.forEach((s) => {
      if (s.posSource !== 'gps' || !o || s.elev === 'file' || s.elev === 'saved') return;
      if (E.saved(s, o).some((p) => E.fill(s, p, o))) return (s.elev = 'saved'), (changed = true);
      if (s.elev === 'approx' || s.elev === 'loading' || s.elev === 'none') return;
      s.elev = 'loading';
      E.terrain(s, o).then((p) => {
        if (s.elev !== 'loading' || !state.sessions.includes(s)) return;
        s.elev = E.fill(s, p, o) ? 'approx' : 'none';
      }, () => s.elev === 'loading' && (s.elev = 'none')).then(() => V && V.cmp && rebuild(true));
    });
    if (changed && V && V.cmp) rebuild(true);
  }

  /**
   * Look the session's track up on the map (once), then redraw if it's on screen. With the
   * Map option off only the circuits bundled with the site are tried ('local' when that
   * finds nothing, so turning Map on asks the servers).
   */
  function findMap(s) {
    const local = !state.opts.map;
    if (s.mapState && !(s.mapState === 'local' && !local)) return;
    const lap = s.laps.filter((l) => l.kind === 'full').sort((a, b) => a.time - b.time)[0] || s.laps.slice().sort((a, b) => b.len - a.len)[0];
    const gps = s.posSource === 'gps' && originRef;
    if (!lap || (!gps && s.posSource !== 'world')) return (s.mapState = 'none');
    s.mapState = 'loading';
    // imagery waits for the lookup to confirm the spot is a circuit (and line the laps up with it)
    IST.Review.MapData.lookup({ origin: gps ? originRef : null, id: s.meta.trackId, track: s.meta.track, x: lap.x, y: lap.y, local }).then((m) => {
      s.map = m;
      s.mapState = m ? 'ok' : local ? 'local' : 'none';
      if (m) learnEdges(s, m);
    }, (e) => {
      // servers down: GPS laps still show imagery where GPS puts them, unchecked
      if (gps) s.map = { geo: IST.Review.Track.geo(originRef.lat, originRef.lon), lines: [], halfWidth: 0, how: 'gps' };
      s.mapState = 'error';
      s.mapError = e && e.message;
    }).then(() => {
      // (new edges reach any session of the track on screen, a GPS one too)
      if (V && V.cmp && (V.cmp.laps[0].entry.s === s || s.edgesLearned)) rebuild(true);
      else mapStatus();
    });
  }
  /**
   * A sim's own file (an .ibt: exact positions, even as lat / lon, and the surface under the
   * car) teaches this browser where the track's edges are; GPS loggers and Garage 61 don't.
   */
  function learnEdges(s, m) {
    if (!m.key || !m.lines.length) return;
    const laps = s.laps.filter((l) => l.kind === 'full' && l.material).sort((a, b) => a.time - b.time).slice(0, 12);
    const P = laps.length ? IST.Review.Edges.learn(laps, m.lines, m.halfWidth) : null;
    if (P) IST.Review.Edges.save(m.key, P, m.geo), (s.edgesLearned = true);
  }
  /** The circuit's corner numbers (Map option only), then a rebuild if that track is on screen. */
  function findCorners(s) {
    if (s.cornerState || !s.meta || !(s.meta.trackId || s.meta.track)) return;
    s.cornerState = 'loading';
    const lap = s.laps.filter((l) => l.kind === 'full').sort((a, b) => a.time - b.time)[0];
    IST.Review.Corners.lookup({ id: s.meta.trackId, name: s.meta.track, len: (lap && lap.len) || s.meta.trackLen }).then((t) => {
      s.turns = t;
      s.cornerState = t ? 'ok' : 'none';
      if (t && V && V.cmp && V.cmp.laps[0].entry.s === s) rebuild(true);
      else if (V) cornerStatus();
    }, () => ((s.cornerState = 'error'), V && cornerStatus()));
  }
  const refSession = () => (byId(state.refId) || {}).s;

  // ---------------------------------------------------------------- drivers
  const drivers = () => Vs.drivers(state.sessions);
  const vsMode = () => (state.mode || (drivers().length > 1 ? 'vs' : 'one')) === 'vs';
  const keyOf = (x) => Vs.driverKey(x.s);
  function driverName(key) {
    const d = drivers().find((x) => x.key === key);
    return state.names[key] || (d ? d.name : 'Unknown');
  }
  /** Short label for a lap in tight spots: "Alex L4", or "L9" with one driver. */
  function lapTag(x, lapNo) {
    if (!x || !vsMode()) return 'L' + lapNo;
    return driverName(keyOf(x)).split(' ')[0].slice(0, 10) + ' L' + lapNo;
  }

  /**
   * A second driver arrived: the reference is the best lap of whoever brought the fewest laps
   * (a reference is usually one lap), timed against the best of whoever brought the most.
   */
  function pickRival() {
    const full = state.laps.filter((x) => complete(x.lap)).sort((a, b) => a.lap.time - b.lap.time);
    const count = (d) => full.filter((x) => keyOf(x) === d.key).length;
    const ds = drivers().filter(count).sort((a, b) => count(a) - count(b));
    if (ds.length < 2) return;
    const theirs = full.find((x) => keyOf(x) === ds[0].key), mine = full.find((x) => keyOf(x) === ds[ds.length - 1].key);
    state.refId = theirs.id;
    state.sel = [theirs.id, mine.id];
    state.solo = null;
  }

  function loadDemo() {
    const text = IST.Review.Demo.csv(7);
    const file = new File([text], 'demo-session.csv', { type: 'text/csv' });
    loadFiles([file]);
  }

  // ------------------------------------------------------------- selection
  const byId = (id) => state.laps.find((x) => x.id === id);
  const bestFull = () => {
    const f = state.laps.filter((x) => complete(x.lap));
    return f.length ? Math.min.apply(null, f.map((x) => x.lap.time)) : NaN;
  };
  function toggle(id) {
    state.solo = null;
    const i = state.sel.indexOf(id);
    if (i >= 0) {
      if (id === state.refId) return;
      state.sel.splice(i, 1);
    } else {
      if (state.sel.length >= MAX_LAPS) return flash('Up to ' + MAX_LAPS + ' laps at once. Untick one first.');
      state.sel.push(id);
    }
    rebuild();
  }
  /** Solo: show one lap on its own, no reference; again (or any other pick) goes back. */
  function solo(id) {
    state.solo = state.solo === id ? null : id;
    rebuild();
  }

  /** Shift-click a lap: just it and the reference, to flip through laps one at a time. */
  function versus(id) {
    state.solo = null;
    state.sel = id === state.refId ? [id] : [state.refId, id];
    rebuild();
  }

  function setRef(id) {
    state.solo = null;
    state.refId = id;
    if (state.sel.indexOf(id) < 0) {
      if (state.sel.length >= MAX_LAPS) state.sel.pop();
      state.sel.push(id);
    }
    rebuild();
  }

  const lapColor = (id) => COLORS[Math.max(0, selIndex(id)) % COLORS.length];

  /** Comparison laps in colour order: reference first, then the order they were picked. */
  function comparison() {
    // a soloed lap stands in as the only lap, in its own colour
    const one = state.solo && byId(state.solo);
    const ref = one || byId(state.refId);
    if (!ref) return null;
    const others = one ? [] : state.sel.filter((id) => id !== state.refId).map(byId).filter(Boolean);
    // the map's centre and edges with Map off too: they're only there when they cost no server anything
    const m = ref.s.map;
    const colors = [lapColor(ref.id)].concat(others.map((o) => lapColor(o.id)));
    const edgesOn = m && m.key ? (cx, cy, n) => IST.Review.Edges.onGrid(m.key, m.geo, cx, cy, n) : null;
    const cmp = Cmp.build(ref.lap, others.map((o) => o.lap), colors, m && m.lines.length ? { lines: m.lines, halfWidth: m.halfWidth, edgesOn } : null);
    cmp.laps.forEach((L, k) => (L.entry = k === 0 ? ref : others[k - 1]));
    // only on a full lap: the data's corners are shares of one
    if (state.opts.map && ref.s.turns && ref.lap.kind === 'full') cmp.turns = IST.Review.Corners.place(cmp, ref.s.turns);
    // a part lap can't say how high the rest of the circuit is: the ground borrows a whole lap's heights
    if (ref.lap.kind !== 'full') {
      const whole = state.laps.filter((x) => x.s === ref.s && x.lap.kind === 'full').sort((a, b) => a.lap.time - b.lap.time)[0];
      if (whole) cmp.ground = { x: whole.lap.x, y: whole.lap.y, z: whole.lap.z, step: whole.lap.step };
    }
    return cmp;
  }

  // ------------------------------------------------------------------ view
  function open(o) {
    o = o || {};
    IST.App.show('screen-review');
    render();
    if (o.pick) picker();
    else if (o.demo) loadDemo();
    else if (o.files) loadFiles(o.files, o.stint);
  }

  function close() {
    loadGen++;
    state.loading = null;
    teardown();
    IST.App.exitToMenu();
    syncCard();
  }

  /** The Review tab's card: with laps still in memory, its first action goes back to them. */
  function syncCard() {
    const card = document.getElementById('review-card');
    if (!card) return;
    const openBtn = card.querySelector('#btn-review-open');
    let resume = card.querySelector('#btn-review-resume');
    const n = state.laps.length;
    if (n && !resume) {
      resume = h('button', { class: 'btn primary', id: 'btn-review-resume', onclick: () => open() });
      openBtn.before(resume);
    }
    if (resume) {
      resume.classList.toggle('hidden', !n);
      resume.textContent = 'Resume: ' + n + (n === 1 ? ' lap' : ' laps') + ' loaded';
    }
    openBtn.classList.toggle('primary', !n);
  }

  function teardown() {
    if (!V) return;
    cancelAnimationFrame(V.raf);
    V.detach && V.detach();
    V.ro && V.ro.disconnect();
    V.traces && V.traces.destroy();
    V.map && V.map.destroy();
    V.scene && V.scene.dispose();
    V.R && V.R.destroy();
    window.removeEventListener('keydown', V.onKey, true);
    if (V.popAway) document.removeEventListener('pointerdown', V.popAway, true);
    V = null;
  }

  function header() {
    const has = state.sessions.length > 0;
    return h('div', { class: 'res-head' },
      h('div', null, h('span', { class: 'tag rv-tag' }, 'Telemetry'), h('h1', null, 'Lap Viewer')),
      h('div', { class: 'view-head-actions' },
        has ? h('button', { class: 'btn ghost', onclick: clearWithUndo, title: 'Forget every loaded file (you can undo it)' }, 'Clear') : null,
        IST.Review.Watch && IST.Review.Watch.control ? IST.Review.Watch.control() : null,
        h('button', { class: 'btn', onclick: openGarage61, title: 'Import laps from your Garage 61 account' }, 'Garage 61'),
        h('button', { class: 'btn', onclick: picker }, has ? 'Add files' : 'Open files'),
        h('button', { class: 'btn primary', onclick: close }, 'Done')));
  }

  /** The Garage 61 import panel; laps it brings back load like dropped files. */
  function openGarage61() {
    const s = state.sessions[0];
    // the layout's year rides on iRacing's track id ("lagunaseca 2026"), for picking the updated version on Garage 61
    const year = s && /\b(?:19|20)\d\d\b/.exec(s.meta.track + ' ' + (s.meta.trackId || ''));
    const ctx = s ? { track: s.meta.track || '', car: s.meta.car || '', year: year ? year[0] : '' } : {};
    // the stint's best complete lap, for the bookmark's "Find similar laps"
    const best = s && state.laps.filter((x) => x.s === s && complete(x.lap)).sort((a, b) => a.lap.time - b.lap.time)[0];
    if (best) Object.assign(ctx, { lapTime: best.lap.time, trackTemp: best.lap.cond && best.lap.cond.trackTemp, airTemp: best.lap.cond && best.lap.cond.airTemp });
    const p = IST.Review.Garage61.panel(ctx, (files) => {
      IST.App.closeModal();
      if (root().classList.contains('hidden')) return; // left the page meanwhile
      loadFiles(files);
    });
    IST.App.openModal(p.el, p.dispose);
  }

  function clearAll() {
    state.stint = null;
    loadGen++;
    Object.assign(state, { loading: null, sessions: [], laps: [], refId: null, sel: [], errors: [], warnings: [], cursor: -1, cursorF: -1, playing: false, partialsOpen: new Set(), solo: null, mode: null, undo: null });
    originRef = null;
    render();
  }

  /** The header's Clear: forget everything, but keep it until the next load so Undo can bring it back. */
  function clearWithUndo() {
    const keep = { sessions: state.sessions, laps: state.laps, refId: state.refId, sel: state.sel, errors: state.errors, warnings: state.warnings, partialsOpen: state.partialsOpen, mode: state.mode, originRef };
    clearAll();
    state.undo = keep;
    render();
  }
  function undoClear() {
    const u = state.undo;
    if (!u) return;
    loadGen++;
    originRef = u.originRef;
    Object.assign(state, { sessions: u.sessions, laps: u.laps, refId: u.refId, sel: u.sel, errors: u.errors, warnings: u.warnings, partialsOpen: u.partialsOpen, mode: u.mode, solo: null, undo: null, loading: null });
    render();
  }

  function render() {
    teardown();
    const r = root();
    r.innerHTML = '';
    // the viewer fills the window (stage over traces, side column beside); the other states scroll
    r.classList.toggle('rv-fit', !state.loading && state.laps.length > 0);
    r.append(header());
    if (state.loading) return r.append(loadingBox());
    if (!state.laps.length) return r.append(emptyBox());
    r.append(viewer());
    start();
  }

  function dropTarget(el) {
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      el.classList.add('rv-over');
    });
    el.addEventListener('dragleave', () => el.classList.remove('rv-over'));
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      el.classList.remove('rv-over');
      if (e.dataTransfer.files.length) loadFiles(e.dataTransfer.files);
    });
    return el;
  }

  function emptyBox() {
    const u = state.undo, files = u ? u.sessions.length : 0;
    return h('div', null,
      u ? h('div', { class: 'rv-undo', role: 'status' },
        h('span', null, 'Cleared ' + files + (files === 1 ? ' file' : ' files') + ' (' + u.laps.length + (u.laps.length === 1 ? ' lap' : ' laps') + ').'),
        h('button', { class: 'btn small', onclick: undoClear }, 'Undo')) : null,
      state.errors.length ? errorList() : null,
      dropTarget(h('div', { class: 'rv-drop' },
        h('div', { class: 'rv-drop-title' }, 'Drop telemetry files here'),
        h('p', { class: 'muted' }, 'Read in this browser. Telemetry is never uploaded; only each track’s heights are kept here, for laps without them.'),
        h('p', { class: 'muted small' }, 'With Map on, the track’s location is sent to OpenStreetMap and Esri for its outline and satellite imagery.'),
        h('div', { class: 'card-actions rv-drop-actions' },
          h('button', { class: 'btn primary', onclick: picker }, 'Open files'),
          h('button', { class: 'btn', onclick: openGarage61 }, 'Import from Garage 61'),
          h('button', { class: 'btn ghost', onclick: loadDemo }, 'Try a demo session')),
        h('ul', { class: 'rv-formats-list' },
          h('li', null, h('b', null, 'iRacing .ibt'), h('span', { class: 'muted' }, ' · from Documents\\iRacing\\telemetry (Alt+L in the car to record)')),
          h('li', null, h('b', null, 'MoTeC .ld + .ldx'), h('span', { class: 'muted' }, ' · ACC, rFactor 2, Le Mans Ultimate. Drop both: the .ldx holds the lap markers')),
          h('li', null, h('b', null, 'CSV'), h('span', { class: 'muted' }, ' · MoTeC i2 export, Garage 61, SimHub and others. Columns are matched by name'))))));
  }

  function loadingBox() {
    const L = state.loading;
    return h('div', { class: 'rv-drop rv-loading' },
      h('div', { class: 'rv-drop-title' }, 'Reading telemetry…'),
      h('div', { class: 'rv-bar' }, h('div', { class: 'rv-bar-fill', id: 'rv-bar', style: 'width:' + Math.round(L.p * 100) + '%' })),
      h('p', { class: 'muted small', id: 'rv-bar-label' }, L.label));
  }
  function updateProgress() {
    const b = document.getElementById('rv-bar'), l = document.getElementById('rv-bar-label');
    if (b) b.style.width = Math.round(state.loading.p * 100) + '%';
    if (l) l.textContent = state.loading.label;
  }

  function errorList() {
    return h('div', { class: 'rv-msgs' },
      state.errors.map((e) => h('p', { class: 'rv-msg rv-err' }, h('b', null, e.file), ' · ' + e.message)));
  }

  // ---------------------------------------------------------------- viewer
  function seg(options, cur, onPick) {
    const el = h('div', { class: 'seg', role: 'group' });
    options.forEach(([v, label, title]) => {
      const b = h('button', { class: 'seg-b' + (v === cur ? ' on' : ''), title: title || null, onclick: () => {
        el.querySelectorAll('.seg-b').forEach((x) => x.classList.toggle('on', x === b));
        onPick(v);
      } }, label);
      el.append(b);
    });
    return el;
  }
  /** A view checkbox; after(): what the change needs (default: a full rebuild). */
  function check(label, key, title, after) {
    const input = h('input', { type: 'checkbox', checked: state.opts[key] });
    input.addEventListener('change', () => {
      state.opts[key] = input.checked;
      saveLayers();
      (after || (() => rebuild(true)))();
    });
    return h('label', { class: 'view-check', title: title || null }, input, label);
  }

  function mapCheck() {
    const input = h('input', { type: 'checkbox', checked: state.opts.map });
    input.addEventListener('change', () => {
      state.opts.map = input.checked;
      saveLayers();
      if (input.checked) state.sessions.forEach((s) => (findMap(s), findCorners(s))), findHeights();
      rebuild(true);
    });
    return h('label', { class: 'view-check', title: 'Satellite ground, the true track centre and (for files without them) approximate heights, looked up by the track’s location (OpenStreetMap, Esri, AWS Terrain Tiles)' }, input, 'Map');
  }

  /**
   * Where the track, ground, turn numbers and heights came from: one short row in the 3D
   * view (the Sources button, notes only for what's degraded, and the credit the imagery
   * terms ask to keep visible), with the detail and full attributions in a pop-out.
   */
  function mapStatus() {
    const bar = V && V.stage.querySelector('.rv-sources');
    if (!bar || !V.cmp) return;
    const s = refSession(), src = V.cmp.centre.source, on = state.opts.map, rows = [], notes = [];
    const edges = { kerbs: 'from kerb strikes', 'laps-ibt': 'from .ibt laps', osm: 'map width', typical: 'typical width' }[V.cmp.centre.edges];
    // track centre
    let centre;
    if (src === 'map') centre = 'OpenStreetMap' + (on && s && s.map && s.map.shift >= 1 ? ', GPS lined up with it (' + Math.round(s.map.shift) + ' m)' : '');
    else if (!on) centre = 'estimated from the laps (Map off)';
    else if (!s || s.mapState === 'loading') centre = 'looking up…';
    else if (s.mapState === 'error') (centre = 'lookup failed' + (s.mapError ? ' (' + s.mapError + ')' : '') + ', estimated from the laps'), notes.push('Map lookup failed');
    else if (s.mapState !== 'ok') centre = s.posSource === 'reckoned' || s.posSource === 'none' ? 'estimated from the laps (no position in this file)' : s.posSource === 'gps' ? 'estimated from the laps (no race track on the map here)' : 'estimated from the laps (track not found on the map)';
    else centre = 'estimated from the laps (no outline on the map)';
    rows.push(['Track centre', centre]);
    if (edges) rows.push(['Track edges', edges]);
    const imagery = on && s && s.map && s.mapState !== 'loading';
    rows.push(['Ground', !on ? 'Map off' : V.noImagery ? 'satellite imagery unavailable' : imagery ? 'Esri World Imagery' : 'looking up…']);
    if (on && V.noImagery) notes.push('Imagery unavailable');
    // turn numbers
    const T = V.cmp.turns;
    let turns = 'estimated from braking zones';
    if (T && T.length) {
      const n = T.filter((c) => c.official).length;
      turns = (n === T.length ? 'the circuit’s' : n ? 'partly the circuit’s' : 'estimated') + (T.some((c) => c.name) ? ', with corner names' : '');
    } else if (on && s && s.cornerState === 'loading') turns = 'looking up…';
    rows.push(['Turn numbers', turns]);
    // heights
    const ev = new Set(V.cmp.laps.map((l) => l.entry.s.elev || 'file'));
    const approx = ev.has('approx');
    let elev = 'from the file';
    if (approx) (elev = 'approximate, from terrain data (±5 m)'), notes.push('Elevation approximate');
    else if (ev.has('loading')) elev = 'looking up…';
    else if (ev.has('none')) (elev = 'none in ' + (ev.size > 1 ? 'some files' : 'this file') + ' (terrain lookup failed)'),notes.push('No elevation');
    else if (ev.has('saved')) elev = 'from a saved .ibt of this track';
    rows.push(['Elevation', elev]);
    // credits: the short one stays on screen whenever map data is drawn
    const usedMap = on && s && s.map, credits = [];
    if (usedMap) credits.push(IST.Review.MapData.ATTRIB);
    else if (src === 'map') credits.push('Track © OpenStreetMap contributors (ODbL)');
    if (approx) credits.push(IST.Review.Elevation.ATTRIB);
    const short = usedMap ? (/Powered by Esri/.test(IST.Review.MapData.ATTRIB) ? 'Powered by Esri · ' : '') + '© Esri, OpenStreetMap' : src === 'map' ? '© OpenStreetMap' : '';
    bar.querySelector('.rv-sources-notes').replaceChildren(...notes.map((n) => h('span', { class: 'rv-sources-note' }, n)));
    bar.querySelector('.rv-sources-credit').textContent = short;
    bar.querySelector('.rv-sources-pop').replaceChildren(
      h('dl', null, rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)])),
      credits.length ? h('p', { class: 'rv-sources-attrib' }, credits.join(' · ')) : null);
  }
  const cornerStatus = mapStatus;

  /** The Sources row's button opens its pop-out; a click elsewhere or Esc closes it. */
  function sourcesBar() {
    const pop = h('div', { class: 'rv-sources-pop hidden', role: 'dialog', 'aria-label': 'Where the track and data come from' });
    const btn = h('button', { class: 'btn small rv-sources-btn', 'aria-expanded': 'false', title: 'Where the track, ground, turn numbers and elevation come from' }, 'Sources');
    const set = (open) => {
      pop.classList.toggle('hidden', !open);
      btn.setAttribute('aria-expanded', String(open));
      btn.classList.toggle('on', open);
    };
    btn.addEventListener('click', (e) => (e.stopPropagation(), set(pop.classList.contains('hidden'))));
    document.addEventListener('pointerdown', (e) => !bar.contains(e.target) && set(false));
    document.addEventListener('keydown', (e) => e.key === 'Escape' && set(false));
    const bar = h('div', { class: 'rv-sources' }, pop, btn, h('span', { class: 'rv-sources-notes' }), h('span', { class: 'rv-sources-credit' }));
    return bar;
  }

  const HINTS = {
    orbit: 'Drag to orbit · right-drag to pan · wheel to zoom · hover a line to scrub',
    follow: 'Drag to turn the camera · wheel to zoom · scrub on the traces, with ← → or Play',
  };

  function viewer() {
    const layersBtn = h('button', { class: 'btn small rv-layers-btn' + (state.drawer ? ' on' : ''), 'aria-expanded': String(state.drawer), title: 'Line colour, fence and markers in the 3D view (L)', onclick: () => setDrawer(!state.drawer) }, 'Layers');
    const drawer = h('div', { class: 'rv-drawer' + (state.drawer ? '' : ' hidden'), role: 'dialog', 'aria-label': '3D layers' });
    const legend = h('div', { class: 'rv-legend' });
    const gl = h('canvas', { class: 'rv-gl', tabindex: 0, 'aria-label': '3D track view' });
    const overlay = h('canvas', { class: 'rv-overlay', 'aria-hidden': 'true' });
    const rain = h('div', { class: 'rv-rain hidden', 'aria-hidden': 'true' });
    const wetChip = h('span', { class: 'rv-wet hidden', role: 'status' });
    const traces = h('canvas', { class: 'rv-traces' });
    const play = h('button', { class: 'btn small', onclick: () => setPlaying(!state.playing), title: 'Play the reference lap (Space)' }, state.playing ? 'Pause' : 'Play');
    const camSeg = seg(IST.Review.Rigs.MODES.map((m, i) => [m[0], m[1], m[2] + ' (' + (i + 1) + ')']), state.camMode || 'orbit', (m) => setCam(m));
    const hint = h('div', { class: 'rv-hint' }, HINTS.orbit);
    const pip = h('div', { class: 'rv-pip hidden', role: 'group', 'aria-label': 'Reference lap' });
    const mapCanvas = h('canvas', { class: 'rv-map-canvas', 'aria-label': 'Track map: hover to preview a point, click to move the cursor there' });
    const trackMap = h('div', { class: 'rv-map hidden', role: 'group', 'aria-label': 'Track map' }, mapCanvas);
    const stage = dropTarget(h('div', { class: 'rv-stage' }, gl, overlay, rain,
      h('div', { class: 'rv-toolbar' },
        camSeg,
        h('div', { class: 'rv-toolbar-row' }, play, seg([[0.5, '½×'], [1, '1×'], [2, '2×'], [4, '4×']], state.rate, (r) => (state.rate = r))),
        h('div', { class: 'rv-toolbar-end' }, wetChip, layersBtn)),
      hint,
      sourcesBar(),
      legend,
      pip,
      trackMap,
      drawer));
    gl.addEventListener('pointerdown', () => state.drawer && setDrawer(false));
    const inputs = h('select', { 'aria-label': 'Whose fence, paint and markers to draw' });
    inputs.addEventListener('input', () => {
      state.opts.inputs = inputs.value;
      V.fences = whose();
      restyle();
    });

    const lapsPanel = h('div', { class: 'view-panel rv-laps' });
    const readout = h('div', { class: 'view-panel rv-readout' });
    const condPanel = h('div', { class: 'view-panel rv-cond hidden' });
    const lanesBox = h('div', { class: 'rv-lanebar', role: 'toolbar', 'aria-label': 'Trace lanes' });
    const tracesWrap = h('div', { class: 'rv-traces-wrap' }, traces);
    const cornerBar = h('div', { class: 'rv-corners hidden', role: 'toolbar', 'aria-label': 'Time lost or gained per corner' });
    const focusBar = h('div', { class: 'rv-focus hidden', role: 'status', 'aria-live': 'polite' });
    V = { glEl: gl, overlay, tracesEl: traces, tracesWrap, stage, play, camSeg, hint, pip, trackMap, mapCanvas, inputs, lapsPanel, readout, condPanel, lanesBox, cornerBar, focusBar, drawer, layersBtn, legend, rain, wetChip, dirty: true };
    return h('div', { class: 'rv-layout' },
      h('div', { class: 'rv-main' }, stage,
        h('div', { class: 'rv-traces-box' }, lanesBox, cornerBar, focusBar, tracesWrap),
        keyLegend()),
      h('div', { class: 'rv-side' },
        condPanel, lapsPanel, readout,
        state.errors.length || state.warnings.length
          ? h('div', { class: 'view-panel rv-notes' }, h('h2', null, 'Notes'),
            state.errors.map((e) => h('p', { class: 'rv-msg rv-err' }, h('b', null, e.file), ' · ' + e.message)),
            state.warnings.map((w) => h('p', { class: 'rv-msg' }, w)))
          : null));
  }

  /** One line under the traces: the keyboard shortcuts, then how to zoom the traces. */
  function keyLegend() {
    const n = IST.Review.Rigs.MODES.length;
    const key = (k, what) => h('span', { class: 'rv-key-item' }, k.map((x) => h('kbd', null, x)), ' ' + what);
    const zoom = 'Drag across the traces to zoom both views to that stretch · shift-drag to pan · wheel to zoom · double-click for the whole lap · the corner icon by a lane’s name expands it';
    return h('div', { class: 'rv-traces-hint rv-keys', 'aria-label': 'Keyboard shortcuts' },
      key(['Space'], 'play'), key(['1–' + n], 'camera'), key(['C'], 'next camera'), key(['L'], 'layers'), key(['M'], 'map'),
      key(['←', '→'], '10 m, with Shift 100 m'), key(['Shift'], 'click a corner: loop it'), key(['Esc'], 'close'),
      h('span', { class: 'rv-keys-zoom', title: zoom }, 'Traces: drag to zoom · double-click for the whole lap'));
  }

  /**
   * The Conditions panel: the compared laps' track conditions, folded to one line that
   * says whether they differ. Hidden when no lap has any. Never touches the analysis.
   */
  function conditions() {
    const P = V.condPanel, cmp = V.cmp;
    const C = IST.Review.Conditions.compare(cmp.laps.map((L) => L.lap.cond));
    wetCue();
    P.innerHTML = '';
    P.classList.toggle('hidden', !C.rows.length);
    if (!C.rows.length) return;
    const many = cmp.laps.length > 1;
    const verdict = !many ? '' : C.differs ? C.differs + (C.differs === 1 ? ' difference' : ' differences') : 'Same for these laps';
    const det = h('details', { class: 'rv-cond-box', open: state.condOpen },
      h('summary', null, h('span', { class: 'rv-cond-title' }, 'Conditions'),
        verdict ? h('span', { class: 'rv-cond-verdict' + (C.differs ? ' warn' : '') }, verdict) : null));
    det.addEventListener('toggle', () => (state.condOpen = det.open));
    const tb = h('table', { class: 'rv-cond-table' },
      many ? h('tr', null, h('th', null, ''), cmp.laps.map((L, k) => h('th', null, h('i', { class: 'rv-swatch', style: 'background:' + L.color }), (k || state.solo ? '' : 'Ref ') + (vsMode() ? lapTag(L.entry, L.lap.lapNo) : L.lap.lapNo)))) : null,
      C.rows.map((r) => h('tr', { class: r.differs ? 'differs' : '', title: r.differs && r.apart ? r.apart + ' apart' : '' },
        h('td', null, r.label), r.values.map((v) => h('td', null, v)))));
    det.append(tb);
    if (C.differs) det.append(h('p', { class: 'hint' }, 'Grip and balance change with conditions, so part of the gap between these laps may be the track, not the driving.'));
    P.append(det);
  }

  /** Faint rain over the 3D view and a Wet chip when any compared lap ran wet, so odd lines and braking points have a reason. */
  function wetCue() {
    const cmp = V.cmp, marks = wetMarks();
    const marked = cmp.laps.map((L) => marks.has(L.entry.s.file));
    const W = IST.Review.Conditions.wet(cmp.laps.map((L, k) => (marked[k] ? Object.assign({}, L.lap.cond, { wetness: 0.5 }) : L.lap.cond)));
    V.rain.classList.toggle('hidden', !W);
    V.wetChip.classList.toggle('hidden', !W);
    if (!W) return;
    V.rain.style.setProperty('--rain', W.level.toFixed(2));
    V.rain.classList.toggle('falling', state.playing);
    const n = W.laps.filter(Boolean).length, all = n === W.laps.length;
    const names = cmp.laps.filter((_, k) => W.laps[k]).map((L) => (vsMode() ? lapTag(L.entry, L.lap.lapNo) : 'lap ' + L.lap.lapNo));
    V.wetChip.replaceChildren(rainIcon(), h('span', null, all ? (W.rain ? 'Wet · rain' : 'Wet track') : 'Wet · ' + n + ' of ' + W.laps.length + ' laps'));
    V.wetChip.title = (all ? 'Every lap shown ran on a wet track' : 'Ran wet: ' + names.join(', ')) + '. Lines and braking points may differ from the dry. ' + (marked.some(Boolean) ? 'Includes laps you marked wet.' : 'Details in Conditions.');
  }
  function rainIcon() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 12 12');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = '<path d="M6 1.2C4.6 3.3 3 5.1 3 7a3 3 0 0 0 6 0c0-1.9-1.6-3.7-3-5.8z" fill="currentColor"/>';
    return svg;
  }

  /** Options for the Inputs select: all laps, off, or one lap; keeps the choice if it still exists. */
  function inputOptions() {
    const sel = V.inputs, cmp = V.cmp;
    const opts = [['all', 'All laps'], ['none', 'None']].concat(cmp.laps.map((L, k) => ['lap' + k, (k || state.solo ? '' : 'Ref · ') + (vsMode() ? who(L.entry) + ' · ' : '') + 'Lap ' + L.lap.lapNo]));
    if (!opts.some((o) => o[0] === state.opts.inputs)) state.opts.inputs = 'all';
    sel.innerHTML = '';
    opts.forEach(([v, l]) => sel.append(h('option', { value: v, selected: v === state.opts.inputs }, l)));
    return whose();
  }
  /** Per lap: does the Whose choice include it. */
  function whose() {
    const o = state.opts.inputs;
    return V.cmp.laps.map((_, k) => o === 'all' || o === 'lap' + k);
  }

  /*
   * Lap status glyphs, drawn to the right of the lap number: marshal flags for what
   * happened on track, line icons for the pit lane. Clean laps carry none.
   */
  const OFF_RED = Th.off, PIT_BLUE = Th.sky, POLE = '#c9cfd9', GREY = Th.dim;
  const pole = '<path d="M2 1V11.5" stroke="' + POLE + '" stroke-width="1.2"/>';
  const ICON = {
    off: pole + '<rect x="2.6" y="1" width="8.4" height="6" fill="' + OFF_RED + '"/>',
    crash: pole + '<rect x="2.6" y="1" width="8.4" height="6" fill="#15171c"/><circle cx="6.8" cy="4" r="2.3" fill="' + Th.crash + '"/>',
    reset: '<path d="M9.8 6A3.8 3.8 0 1 1 6 2.2H9" fill="none" stroke="' + Th.lilac + '" stroke-width="1.5" stroke-linecap="square"/><path d="M7.4 .7L9.6 2.2L7.4 3.9Z" fill="' + Th.lilac + '"/>',
    pitOut: '<path d="M5 2H2V10H5M5.5 6H10.5M8.5 3.5L11 6L8.5 8.5" fill="none" stroke="' + PIT_BLUE + '" stroke-width="1.5" stroke-linecap="square"/>',
    pitIn: '<path d="M7 2H10V10H7M1 6H6.5M4.5 3.5L7 6L4.5 8.5" fill="none" stroke="' + PIT_BLUE + '" stroke-width="1.5" stroke-linecap="square"/>',
    part: pole + '<rect x="3.1" y="1.5" width="7.4" height="5" fill="none" stroke="' + GREY + '" stroke-width="1"/>',
  };

  function icon(k, title, n) {
    const s = h('span', { class: 'rv-lap-ic', title });
    s.innerHTML = '<svg viewBox="0 0 12 12" role="img" aria-label="' + title + '">' + ICON[k] + '</svg>';
    if (n > 1) s.append(h('b', null, String(n)));
    return s;
  }

  /** What happened on a lap, in one row of glyphs: off tracks, impacts, a reset, the pit lane. */
  function lapIcons(lap) {
    const out = [], count = (k) => (lap.events || []).filter((e) => e.kind === k).length;
    const offs = count('off'), hits = count('crash');
    if (offs) out.push(icon('off', offs === 1 ? 'Off track once' : 'Off track ' + offs + ' times', offs));
    if (hits) out.push(icon('crash', hits === 1 ? 'Contact: an impact on this lap' : hits + ' impacts on this lap', hits));
    if (lap.reset || lap.tow) out.push(icon('reset', lap.tow ? 'Towed back to the pits during this lap' : 'The car was moved during this lap: a reset, a tow or a session change'));
    if (lap.kind === 'out') out.push(icon('pitOut', 'Out lap, leaving the pits'));
    else if (lap.kind === 'in') out.push(icon('pitIn', 'In lap, to the pits'));
    else if (lap.pit) out.push(icon('pitIn', 'Through the pit lane'));
    // "cut short" only when nothing else already says why the lap isn't a whole one
    if (lap.kind === 'partial' && !out.length) out.push(icon('part', 'Part lap: cut short'));
    if (lap.inc) out.push(h('span', { class: 'rv-lap-inc', title: lap.inc + 'x: incident points iRacing gave on this lap' }, lap.inc + 'x'));
    return out.length ? h('span', { class: 'rv-lap-ics' }, out) : null;
  }

  /** One lap's row: tick (shift-click for it against the reference), swatch, number, flags, time, Solo and Ref. */
  function lapRow(x, best, pip) {
    const done = complete(x.lap);
    const on = selIndex(x.id) >= 0;
    const isRef = x.id === state.refId;
    const d = done && isFinite(best) ? x.lap.time - best : NaN;
    const box = h('input', { type: 'checkbox', checked: on, disabled: isRef, 'aria-label': 'Compare lap ' + x.lap.lapNo + ' (shift-click for it against the reference)' });
    box.addEventListener('change', () => toggle(x.id));
    // in the 3D view's card the reference stands out as itself: the list row only points there
    const away = !pip && isRef && vsMode() && !state.solo;
    // anywhere on the row, not just the box: shift and ctrl pick instead of ticking
    const main = h('label', { class: 'rv-lap-main', title: away ? 'The reference: shown in the card in the 3D view' : 'Shift-click for this lap against the reference' },
      box,
      h('i', { class: 'rv-swatch', style: on || state.solo === x.id ? 'background:' + lapColor(x.id) : '' }),
      h('span', { class: 'rv-lap-no' }, 'Lap ' + x.lap.lapNo),
      away ? h('span', { class: 'rv-lap-away' }, 'in 3D view') : lapIcons(x.lap),
      h('span', { class: 'rv-lap-time', title: x.lap.fuel ? x.lap.fuel.toFixed(2) + ' L of fuel used' : null }, Cmp.fmtLap(x.lap.time)),
      pip || away ? null : h('span', { class: 'rv-lap-d' + (d === 0 ? ' best' : '') }, isFinite(d) ? (d === 0 ? 'best' : '+' + d.toFixed(3)) : ''));
    main.addEventListener('click', (e) => {
      if (!e.shiftKey) return;
      e.preventDefault();
      versus(x.id);
    });
    const alone = state.solo === x.id;
    return h(pip ? 'div' : 'li', { class: 'rv-lap' + (on ? ' on' : '') + (isRef ? ' ref' : '') + (away ? ' away' : '') + (state.solo && !alone ? ' muted' : '') }, main,
      h('button', { class: 'rv-mix' + (alone ? ' on' : ''), title: 'Solo: show this lap on its own', 'aria-pressed': alone ? 'true' : 'false', 'aria-label': 'Solo lap ' + x.lap.lapNo, onclick: () => solo(x.id) }, 'S'),
      h('button', { class: 'rv-ref' + (isRef && !state.solo ? ' on' : ''), disabled: state.solo ? true : null, title: state.solo ? 'No reference while a lap is soloed' : 'Use as reference', onclick: () => setRef(x.id) }, 'Ref'));
  }

  /** A file's heading and its laps: complete laps listed, the rest folded into a partials footer. */
  function sessionBlock(s, body, best) {
    const entries = state.laps.filter((x) => x.s === s);
    // with drivers as headings, the driver's name isn't repeated under each file
    const meta = [s.meta.track, s.meta.car, vsMode() ? '' : s.meta.driver].filter(Boolean).join(' · ');
    // in-car settings at the start of the first timed lap
    const first = entries.map((x) => x.lap).find(complete) || (entries[0] && entries[0].lap);
    const set = first ? [['absSet', 'ABS ', 0], ['tcSet', 'TC ', 0], ['bb', 'BB ', 1]].filter(([k]) => first[k]).map(([k, n, d]) => n + first[k][0].toFixed(d) + (k === 'bb' ? ' %' : '')).join(' · ') : '';
    // a file with no weather of its own gets a Wet switch
    const noWeather = !entries.some((x) => x.lap.cond && (isFinite(x.lap.cond.wetness) || isFinite(x.lap.cond.precip)));
    let wetBtn = null;
    if (noWeather) {
      const on = wetMarks().has(s.file);
      wetBtn = h('button', { class: 'rv-wet-mark' + (on ? ' on' : ''), 'aria-pressed': String(on), title: 'This file has no weather. Mark it wet to show rain in the 3D view.' }, 'Wet');
      wetBtn.addEventListener('click', () => {
        const now = wetBtn.getAttribute('aria-pressed') !== 'true';
        markWet(s.file, now);
        wetBtn.setAttribute('aria-pressed', String(now));
        wetBtn.classList.toggle('on', now);
        if (V && V.cmp) wetCue();
      });
    }
    body.append(h('div', { class: 'rv-file' },
      h('div', { class: 'rv-file-name', title: s.file }, wetBtn, s.file),
      h('div', { class: 'rv-file-meta muted' }, (meta ? meta + ' · ' : '') + s.format),
      set ? h('div', { class: 'rv-file-meta muted', title: 'In-car settings at the start of the first timed lap' }, set) : null));
    const list = h('ul', { class: 'rv-lap-list' }), rest = h('ul', { class: 'rv-lap-list' });
    let partials = 0;
    entries.forEach((x) => {
      const done = complete(x.lap);
      if (!done) partials++;
      (done ? list : rest).append(lapRow(x, best));
    });
    if (list.children.length) body.append(list);
    if (partials) {
      const open = state.partialsOpen.has(s) || (!list.children.length);
      const box = h('details', { class: 'rv-partials', open: open || null },
        h('summary', null, partials + (partials === 1 ? ' partial' : ' partials')), rest);
      box.addEventListener('toggle', () => (box.open ? state.partialsOpen.add(s) : state.partialsOpen.delete(s)));
      body.append(box);
    }
  }

  /** A driver's heading: their name (click to rename), their best lap, and a Ref tag when the reference is theirs. */
  function driverHead(d, best) {
    const ref = byId(state.refId), isRefDriver = ref && keyOf(ref) === d.key && !state.solo;
    const own = state.laps.filter((x) => keyOf(x) === d.key && complete(x.lap));
    const fast = own.length ? Math.min.apply(null, own.map((x) => x.lap.time)) : NaN;
    const name = h('button', { class: 'rv-drv-name', title: 'Rename this driver' }, driverName(d.key));
    name.addEventListener('click', () => {
      const input = h('input', { class: 'rv-drv-input', value: driverName(d.key), 'aria-label': 'Driver name', maxlength: 40 });
      const done = (keep) => {
        if (keep) {
          const v = input.value.trim();
          if (v && v !== d.name) state.names[d.key] = v;
          else delete state.names[d.key];
        }
        labelsChanged();
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') done(true);
        else if (e.key === 'Escape') (e.stopPropagation(), done(false));
      });
      input.addEventListener('blur', () => done(true));
      name.replaceWith(input);
      input.focus();
      input.select();
    });
    return h('div', { class: 'rv-drv' },
      isRefDriver ? h('span', { class: 'rv-drv-tag ref' }, 'Ref') : null,
      name,
      isFinite(fast) ? h('span', { class: 'rv-drv-best', title: 'Best complete lap' + (isFinite(best) && fast > best ? ', +' + (fast - best).toFixed(3) + ' to the fastest' : '') }, Cmp.fmtLap(fast)) : null);
  }

  function lapList() {
    const P = V.lapsPanel, ds = drivers(), vs = vsMode();
    // a pick rebuilds the list: it stays scrolled where it was
    const old = P.querySelector('.rv-laps-list'), side = P.parentElement;
    const keep = { list: old ? old.scrollTop : 0, side: side ? side.scrollTop : 0 };
    if (old) state.lapsScroll = keep;
    else if (state.lapsScroll) Object.assign(keep, state.lapsScroll);
    P.innerHTML = '';
    lapListBody(P, ds, vs);
    const list = P.querySelector('.rv-laps-list');
    if (list) list.scrollTop = keep.list;
    if (side) side.scrollTop = keep.side;
  }
  function lapListBody(P, ds, vs) {
    const tabs = seg([['laps', 'Laps'], ['coach', 'Coaching', 'Where the time goes, what to try next session, and drills']], state.lapsTab, (t) => ((state.lapsTab = t), lapList()));
    tabs.classList.add('rv-laps-tabs');
    tabs.setAttribute('role', 'tablist');
    P.append(tabs);
    if (state.lapsTab === 'coach') return coachTab(P);
    if (ds.length > 1) {
      P.append(h('div', { class: 'rv-mode' }, seg([['one', 'One driver', 'Every lap in one list, to find your own mistakes'], ['vs', 'Vs driver', 'Laps grouped by driver, with the reference in a card in the 3D view']], vs ? 'vs' : 'one', setMode)));
    }
    P.append(h('p', { class: 'hint' }, vs
      ? 'Set one driver’s lap as Ref and tick another’s to race it. Shift-click a lap for just the two.'
      : 'Tick up to ' + MAX_LAPS + ' to compare, or shift-click one for it against the reference. Ref sets the lap the others are timed against.'));
    // the files and laps scroll under the fixed heading when the list is long
    const body = h('div', { class: 'rv-laps-list' });
    P.append(body);
    const best = bestFull();
    if (!vs) return state.sessions.forEach((s) => sessionBlock(s, body, best));
    ds.forEach((d) => {
      const group = h('div', { class: 'rv-drv-group' }, driverHead(d, best));
      d.sessions.forEach((s) => sessionBlock(s, group, best));
      body.append(group);
    });
  }

  // ---------------------------------------------------------- coaching tab
  /** Laps the Coaching tab reads against the reference: the ticked ones, or every complete lap of the driver with the most. */
  function coachLaps(scope) {
    const ref = byId(state.refId);
    if (!ref) return null;
    if (scope === 'stint') return { ref, others: stintLaps().filter((x) => x !== ref && complete(x.lap)) };
    if (scope !== 'session') return { ref, others: state.sel.filter((id) => id !== state.refId).map(byId).filter(Boolean) };
    // a reference from someone else (a Garage 61 lap) is the target, so the laps coached are yours
    const pool = state.laps.filter((x) => x !== ref && complete(x.lap)), count = {};
    pool.forEach((x) => (count[keyOf(x)] = (count[keyOf(x)] || 0) + 1));
    const key = Object.keys(count).sort((p, q) => count[q] - count[p])[0];
    return { ref, others: pool.filter((x) => keyOf(x) === key).slice(0, 40) };
  }
  /** Every lap of the latest stint, in the order driven. */
  const stintLaps = () => (state.stint ? state.laps.filter((x) => state.stint.sessions.includes(x.s)) : []);
  /**
   * The stint at a glance, above its coaching: each lap's time against the reference, incidents,
   * and how close together the complete laps were. A click shows that lap against the reference.
   */
  function stintSummary() {
    const ref = byId(state.refId), laps = stintLaps();
    if (!ref || !laps.length) return null;
    const full = laps.filter((x) => x !== ref && complete(x.lap));
    const times = full.map((x) => x.lap.time), inc = laps.reduce((a, x) => a + (x.lap.inc || 0), 0);
    const mean = times.length ? times.reduce((a, b) => a + b, 0) / times.length : NaN;
    const sd = times.length >= 3 ? Math.sqrt(times.reduce((a, t) => a + (t - mean) * (t - mean), 0) / (times.length - 1)) : NaN;
    const d = (x) => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(2);
    const facts = [];
    if (times.length) facts.push('best ' + d(Math.min.apply(null, times) - ref.lap.time) + ' s', 'average ' + d(mean - ref.lap.time) + ' s');
    if (isFinite(sd)) facts.push('laps within ±' + sd.toFixed(2) + ' s');
    if (laps.some((x) => x.lap.inc != null)) facts.push(inc ? inc + 'x incidents' : 'no incidents');
    const kind = { out: 'out lap', in: 'in lap', partial: 'part lap' };
    return h('div', { class: 'rv-stint' },
      h('p', { class: 'rv-stint-head' }, h('b', null, 'This stint vs ref lap ' + ref.lap.lapNo + ' (' + Cmp.fmtLap(ref.lap.time) + ')'), facts.length ? ': ' + facts.join(', ') : ''),
      h('ol', { class: 'rv-stint-laps' }, laps.map((x) => {
        const L = x.lap, ok = complete(L) && x !== ref, gap = L.time - ref.lap.time;
        return h('li', null, h('button', { class: 'rv-stint-lap' + (state.sel.includes(x.id) && x !== ref ? ' on' : ''), disabled: x === ref ? true : null, title: 'Show lap ' + L.lapNo + ' against the reference', onclick: () => versus(x.id) },
          h('span', { class: 'rv-stint-no' }, 'L' + L.lapNo),
          h('span', { class: 'rv-stint-time' }, ok ? Cmp.fmtLap(L.time) : x === ref ? 'reference' : L.kind !== 'full' ? kind[L.kind] || '' : 'pit lap'),
          h('span', { class: 'rv-stint-gap' + (ok ? (gap > 0.005 ? ' bad' : gap < -0.005 ? ' good' : '') : '') }, ok ? d(gap) : ''),
          h('span', { class: 'rv-stint-inc' + (L.inc ? ' bad' : '') }, L.inc ? L.inc + 'x' : '')));
      })));
  }
  function coachCmp(scope) {
    const C = coachLaps(scope);
    if (!C) return null;
    const label = (C.others.length ? C.others.length + (C.others.length === 1 ? ' lap' : ' laps') + ' vs ' : '') + 'ref lap ' + C.ref.lap.lapNo + (C.others.some((x) => keyOf(x) !== keyOf(C.ref)) ? ' (' + driverName(keyOf(C.ref)) + ')' : '');
    if (scope === 'laps' && !state.solo && V.cmp && V.cmp.laps[0].entry === C.ref) return { cmp: V.cmp, label };
    const key = C.ref.id + '>' + C.others.map((x) => x.id).join(',');
    if (!V.coach || V.coach.key !== key) {
      const cmp = Cmp.build(C.ref.lap, C.others.map((x) => x.lap), null, null);
      if (C.ref.s.turns && C.ref.lap.kind === 'full') cmp.turns = IST.Review.Corners.place(cmp, C.ref.s.turns);
      V.coach = { key, cmp };
    }
    return { cmp: V.coach.cmp, label };
  }
  /** An index on a coaching comparison, on the 3D view's grid (another lap's while one is soloed). */
  const onView = (i, cmp) => (cmp === V.cmp || !V.cmp ? i : Math.round((i * (V.cmp.n - 1)) / Math.max(1, cmp.n - 1)));
  function coachTab(P) {
    const box = h('div', { class: 'rv-laps-list rv-co' });
    P.append(box);
    // the reference read on its own only when it is yours; someone else's lap is never coached
    const foreign = (C) => state.laps.some((x) => keyOf(x) !== keyOf(C.ref));
    const n = (sc) => { const C = coachLaps(sc); return C ? C.others.length || (sc === 'laps' && !foreign(C) ? 1 : 0) : 0; };
    if (!n(state.coachScope) && n('session')) state.coachScope = 'session';
    IST.Review.CoachPanel.render(box, {
      scope: state.coachScope,
      scopes: [['laps', 'ticked laps', n('laps')], ['session', 'whole session', n('session')]].concat(state.stint ? [['stint', 'this stint', n('stint')]] : []),
      lead: (sc) => (sc === 'stint' ? stintSummary() : null),
      setScope: (sc) => ((state.coachScope = sc), lapList()),
      get: coachCmp,
      jump: (i, cmp) => (setCursor(onView(i, cmp)), mapTick()),
      preview: (i, cmp) => mapPreview(i < 0 ? -1 : onView(i, cmp)),
      startDrill: (def) => (close(), IST.App.startDrill(def)),
    });
  }

  function setMode(m) {
    state.mode = m;
    rebuild(true);
  }

  /** A rename: every label that names drivers, without rebuilding the 3D scene. */
  function labelsChanged() {
    if (!V || !V.cmp) return;
    lapList();
    V.fences = inputOptions();
    conditions();
    readout();
    pipCard();
    cornerBar();
  }

  // ------------------------------------------------------------ versus card
  /** The lap that races the reference in the card: another driver's if one is ticked, else the first compared. */
  function rivalIndex() {
    const cmp = V.cmp;
    if (state.solo || !cmp || cmp.laps.length < 2) return -1;
    const refKey = keyOf(cmp.laps[0].entry);
    const k = cmp.laps.findIndex((L, i) => i > 0 && keyOf(L.entry) !== refKey);
    return k > 0 ? k : 1;
  }
  const who = (x) => driverName(keyOf(x));

  /**
   * The battle card in the 3D view's corner. Vs driver: the reference lap's own card with the
   * list's controls and the live gap of the lap racing it. One driver: with 2+ laps, every
   * compared lap's gap and time lost per stretch against the reference. Folds to one line each.
   */
  function pipCard() {
    const el = V.pip, ref = byId(state.refId), vs = vsMode();
    const show = !!ref && !!V.cmp && (vs || (!state.solo && V.cmp.laps.length > 1));
    el.classList.toggle('hidden', !show);
    el.innerHTML = '';
    V.pipVs = [];
    V.pipGrip = null;
    if (!show) return;
    pipPlace();
    const folded = state.pipFolded;
    const ks = vs ? [rivalIndex()].filter((k) => k > 0) : V.cmp.laps.map((L, k) => k).slice(1);
    const fold = h('button', { class: 'rv-pip-fold', 'aria-expanded': String(!folded), title: folded ? (vs ? 'Show the reference lap’s controls' : 'Show the time lost per stretch') : 'Fold to one line', onclick: () => ((state.pipFolded = !folded), pipCard()) }, folded ? '+' : '−');
    const row = (k) => ({ k, delta: h('span', { class: 'rv-pip-delta' }), trend: folded ? null : h('div', { class: 'rv-pip-trend' }), text: '', secKey: null });
    el.classList.toggle('folded', !!folded);
    el.setAttribute('aria-label', vs ? 'Reference lap' : 'Laps against the reference');
    if (vs) {
      const R = ks.length ? row(ks[0]) : null;
      el.append(h('div', { class: 'rv-pip-head' },
        h('span', { class: 'rv-drv-tag ref' }, 'Ref'),
        h('span', { class: 'rv-pip-name', title: 'Reference: ' + driverName(keyOf(ref)) + ', lap ' + ref.lap.lapNo }, who(ref)),
        folded && R ? R.delta : null, fold));
      if (!folded) el.append(lapRow(ref, NaN, true));
      if (!R) {
        if (!folded) el.append(h('div', { class: 'rv-pip-trend' }, state.solo ? 'A lap is soloed: no reference for now.' : 'Tick a lap to race this one.'));
        return;
      }
      const L = V.cmp.laps[R.k];
      if (!folded) {
        el.append(h('div', { class: 'rv-pip-vs' },
          h('span', { class: 'rv-pip-rival', title: who(L.entry) + ', lap ' + L.lap.lapNo }, h('i', { class: 'rv-swatch', style: 'background:' + L.color }), who(L.entry) + ' · Lap ' + L.lap.lapNo),
          R.delta), R.trend);
      }
      V.pipVs = [R];
    } else {
      el.append(h('div', { class: 'rv-pip-head' },
        h('span', { class: 'rv-drv-tag ref' }, 'Ref'),
        h('span', { class: 'rv-pip-name', title: 'Reference: lap ' + ref.lap.lapNo + '. Gaps and time lost are against it' }, 'Lap ' + ref.lap.lapNo),
        h('span', { class: 'rv-pip-time' }, Cmp.fmtLap(ref.lap.time)), fold));
      V.pipVs = ks.map((k) => {
        const R = row(k), L = V.cmp.laps[k];
        el.append(h('div', { class: 'rv-pip-vs' },
          h('span', { class: 'rv-pip-rival', title: 'Lap ' + L.lap.lapNo + ', ' + Cmp.fmtLap(L.lap.time) }, h('i', { class: 'rv-swatch', style: 'background:' + L.color }), 'Lap ' + L.lap.lapNo),
          R.delta));
        if (R.trend) el.append(R.trend);
        return R;
      });
    }
    if (!folded) gripCard(el, [0].concat(ks));
    pipTick();
  }
  /** The card's grip circles, one per car, folding on their own (remembered with the Layers choices). */
  function gripCard(el, ks) {
    if (!IST.Review.Grip.has(V.cmp)) return;
    const open = state.opts.gripCard !== false;
    const toggle = () => ((state.opts.gripCard = !open), saveLayers(), pipCard());
    el.append(h('div', { class: 'rv-pip-grip-head' },
      h('span', { class: 'rv-pip-grip-title', title: 'Each car’s g at the cursor: dot and its last second, the stretch so far faint, the dashed ring is that car’s grip at this speed. The % is the grip used' }, 'Grip circle'),
      h('button', { class: 'rv-pip-fold', 'aria-expanded': String(open), title: open ? 'Hide the grip circles' : 'Show the grip circles', onclick: toggle }, open ? '−' : '+')));
    if (!open) return;
    const cols = Math.min(ks.length, 3), w = 234, R = Math.min(w / cols / 2 - 6, 38), hgt = Math.ceil(ks.length / cols) * (2 * R + 26);
    const canvas = h('canvas', { class: 'rv-pip-grip', role: 'img', 'aria-label': 'Grip circle per car at the cursor' });
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(hgt * dpr);
    canvas.style.width = w + 'px';
    canvas.style.height = hgt + 'px';
    el.append(canvas);
    V.pipGrip = { canvas, ks, w, h: hgt, dpr, key: null };
  }
  function gripTick() {
    const G = V.pipGrip;
    if (!G) return;
    const j = state.cursorF >= 0 ? Math.round(state.cursorF) : -1;
    if (j === G.key) return;
    G.key = j;
    const S = j >= 0 ? Vs.sectors(V.cmp) : [];
    let from = -1;
    S.forEach((s) => s.a <= j && (from = s.a));
    const g = G.canvas.getContext('2d');
    g.setTransform(G.dpr, 0, 0, G.dpr, 0, 0);
    IST.Review.Grip.draw(g, V.cmp, G.ks, j, from, { w: G.w, h: G.h });
  }
  /** Under the toolbar, however many rows it wraps to. */
  function pipPlace() {
    const bar = V.stage.querySelector('.rv-toolbar');
    if (bar && bar.offsetHeight) V.pip.style.top = bar.offsetTop + bar.offsetHeight + 10 + 'px';
  }
  /** The card's numbers at the cursor (at the line until there is one). */
  function pipTick() {
    if (V && V.pipVs) V.pipVs.forEach(pipRow);
    if (V) gripTick();
  }
  function pipRow(P) {
    const at = state.cursorF >= 0, b = Vs.battle(V.cmp, P.k, at ? state.cursorF : V.cmp.n - 1);
    if (!b) return;
    const d = b.delta - (V.focus ? V.cmp.laps[P.k].delta[V.focus.w.a0] : 0), text = (d >= 0 ? '+' : '−') + Math.abs(d).toFixed(3);
    if (text !== P.text) {
      P.text = P.delta.textContent = text;
      P.delta.className = 'rv-pip-delta ' + (d > 0.005 ? 'bad' : d < -0.005 ? 'good' : 'flat');
      P.delta.title = 'Seconds behind (+) or ahead (−) of the reference ' + (at ? 'at the cursor' : 'at the line');
    }
    if (!P.trend) return;
    // between braking zones: what this stretch has cost so far, and what the last one cost in all
    const sec = at ? Vs.sectorAt(V.cmp, P.k, state.cursorF) : Vs.worst(V.cmp, P.k);
    const key = sec ? sec.name + sec.lost.toFixed(3) + (sec.prev ? sec.prev.lost.toFixed(3) : '') : '';
    if (key === P.secKey) return;
    P.secKey = key;
    P.trend.innerHTML = '';
    if (!sec) return;
    const part = (label, x, title) => h('span', { title }, label + ' ', h('b', { class: x.lost > 0.005 ? 'bad' : x.lost < -0.005 ? 'good' : '' }, (x.lost >= 0 ? '+' : '−') + Math.abs(x.lost).toFixed(3)));
    const span = 'from the start of braking to the start of the next braking zone';
    if (!at) P.trend.append(part('Most lost: ' + sec.name, sec, 'The stretch that cost the most, ' + span));
    else {
      P.trend.append(part(sec.name, sec, 'Time lost (+) or gained (−) so far on this stretch, ' + span));
      if (sec.prev) P.trend.append(part(sec.prev.name, sec.prev, 'The stretch before, in full'));
    }
  }

  // ------------------------------------------------------------ corner row
  /** Severity step of a stretch's time: fixed seconds, so a colour means the same on every lap. */
  const severity = (x) => {
    const a = Math.abs(x);
    if (!(a >= 0.02)) return 'flat';
    return (x > 0 ? 'bad' : 'good') + (a >= 0.15 ? ' s3' : a >= 0.06 ? ' s2' : ' s1');
  };

  /**
   * Above the traces: the battle card's time lost (+) or gained (−) per stretch, for the lap racing
   * the reference, in track order. Hover previews the stretch on the traces; a click moves the cursor
   * to its start and zooms the traces to it, and a second click goes back to the whole lap.
   */
  function cornerBar() {
    const el = V.cornerBar, cmp = V.cmp, k = cmp ? rivalIndex() : -1;
    const S = k > 0 ? Vs.sectors(cmp) : [];
    el.innerHTML = '';
    V.corners = null;
    el.classList.toggle('hidden', !S.length);
    if (!S.length) return;
    const L = cmp.laps[k];
    if (V.cornerOn != null && !S[V.cornerOn]) V.cornerOn = null;
    const chips = S.map((sec, q) => {
      const x = L.delta[sec.b] - L.delta[sec.a], on = V.cornerOn === q;
      const b = h('button', { class: 'rv-corner ' + severity(x) + (on ? ' on' : ''), 'aria-pressed': String(on), tabindex: q === (V.cornerOn || 0) ? 0 : -1,
        title: sec.name + ': ' + (x >= 0 ? 'lost ' : 'gained ') + Math.abs(x).toFixed(3) + ' s, from the start of braking to the next braking zone. Click to go there; Shift-click to loop it against the reference',
        onclick: (e) => (e.shiftKey ? toggleFocus(q) : pickCorner(q)), onpointerenter: () => V.traces.setPreview(sec.a, sec.b), onpointerleave: () => V.traces.setPreview(V.mapPreview == null ? -1 : V.mapPreview),
        onfocus: () => V.traces.setPreview(sec.a, sec.b), onblur: () => V.traces.setPreview(-1) },
        h('span', { class: 'rv-corner-name' }, sec.name), h('b', null, (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(2)));
      return b;
    });
    el.onkeydown = (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const i = chips.indexOf(document.activeElement);
      if (i < 0) return;
      e.preventDefault();
      e.stopPropagation();
      const n = chips[Math.max(0, Math.min(chips.length - 1, i + (e.key === 'ArrowRight' ? 1 : -1)))];
      chips.forEach((c) => (c.tabIndex = c === n ? 0 : -1));
      n.focus();
      n.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    el.append(h('span', { class: 'rv-corners-who', title: 'Lap ' + L.lap.lapNo + ' against the reference, per stretch' }, h('i', { class: 'rv-swatch', style: 'background:' + L.color }), 'L' + L.lap.lapNo),
      h('div', { class: 'rv-corners-list' }, chips));
    V.corners = { S, chips, here: -1 };
    cornerTick();
    // a new comparison keeps the loop on the same corner when it still exists
    const F = V.focus;
    if (F) {
      const q = S.findIndex((x) => x.name === F.sec.name);
      V.focus = null;
      if (q >= 0) setFocus(q, true);
      else clearFocus();
    }
  }
  function pickCorner(q) {
    const sec = V.corners && V.corners.S[q];
    if (!sec) return;
    if (V.focus) clearFocus(true);
    const again = V.cornerOn === q;
    markCorner(again ? null : q);
    if (again) {
      V.traces.zoom();
      if (V.cam.mode === 'orbit') frameAll();
      return;
    }
    setCursor(sec.a);
    V.traces.zoom(sec.a, sec.b);
    if (V.cam.mode === 'orbit') frameRange(sec.a, sec.b);
  }
  function markCorner(q) {
    V.cornerOn = q;
    if (V.corners) V.corners.chips.forEach((c, i) => {
      c.classList.toggle('on', i === q);
      c.setAttribute('aria-pressed', String(i === q));
    });
  }
  /** Mark the stretch the cursor is in. */
  function cornerTick() {
    const C = V && V.corners;
    if (!C) return;
    const f = state.cursorF;
    let i = -1;
    if (f >= 0) for (i = C.S.length - 1; i > 0 && f < C.S[i].a; i--);
    if (i === C.here) return;
    if (C.chips[C.here]) C.chips[C.here].classList.remove('here');
    if (C.chips[i]) C.chips[i].classList.add('here');
    C.here = i;
  }

  // ------------------------------------------------------ corner comparison
  /**
   * Shift-click on a corner chip: loop that corner with every lap's clock restarted just before the
   * first of them brakes or lifts, so the cars start level and the time each loses is this corner's alone.
   */
  function toggleFocus(q) {
    if (V.focus && V.focus.q === q) clearFocus();
    else setFocus(q);
  }
  function setFocus(q, keep) {
    const sec = V.corners && V.corners.S[q], k = rivalIndex();
    if (!sec || k < 1) return;
    const w = Fo.span(V.cmp, sec);
    V.focus = { q, sec, w, k };
    markCorner(null);
    V.corners.chips.forEach((c, i) => c.classList.toggle('loop', i === q));
    V.traces.focus({ a0: w.a0, b1: w.b1, k });
    focusBar();
    if (!keep) {
      if (V.cam.mode === 'orbit') frameRange(w.a0, w.b1);
      setCursor(w.a0);
      setPlaying(true);
    }
    readout();
    dirty();
  }
  function clearFocus(quiet) {
    if (!V.focus) return;
    V.focus = null;
    V.loopHold = 0;
    if (V.corners) V.corners.chips.forEach((c) => c.classList.remove('loop'));
    V.traces.focus(null);
    focusBar();
    if (!quiet) {
      setPlaying(false);
      if (V.cam.mode === 'orbit') frameAll();
    }
    readout();
    dirty();
  }
  const fmtS = (x) => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(2) + ' s';
  const WHERE = { entry: 'on entry', mid: 'mid-corner', exit: 'on exit' };
  const LINE_TITLE = { setup: 'Line set up by the turn before', entryWidth: 'Road left unused on the way in', apex: 'Wide of the apex', exitWidth: 'Exit left unused' };
  /** "more oversteer on entry and mid-corner": phases that lean the same way share one phrase. */
  function balPhrase(bal) {
    const big = (bal || []).filter((p) => Math.abs(p.diff) >= 1.5), groups = [], out = [];
    big.forEach((p) => {
      const us = p.diff > 0, last = groups[groups.length - 1];
      if (last && last.us === us) last.ps.push(p);
      else groups.push({ us, ps: [p] });
    });
    const list = (xs) => xs.map((x, i) => (i ? (i === xs.length - 1 ? ' and ' : ', ') : '') + x).join('');
    groups.forEach((gr, i) => {
      if (i) out.push(' but ');
      const tip = gr.ps.map((p) => (p.diff > 0 ? '+' : '−') + Math.abs(p.diff).toFixed(1) + '° ' + WHERE[p.phase]).join(', ');
      out.push(h('span', { class: gr.us ? 'us' : 'os', title: 'Average extra steering lock against the reference, degrees of wheel: ' + tip }, 'more ' + (gr.us ? 'understeer' : 'oversteer')),
        ' ' + list(gr.ps.map((p, j) => (j && gr.ps[0].phase === 'entry' && p.phase !== 'mid' ? p.phase : WHERE[p.phase]))));
    });
    return out;
  }
  /** A looping arrow, drawn so it matches the page's stroke icons. */
  function loopIcon() {
    const el = h('span', { class: 'rv-focus-loop', 'aria-hidden': 'true' });
    el.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M12.2 1.6v2.8H9.4"/></svg>';
    return el;
  }
  /** The costliest habit the Coaching analysis finds on this lap in the looped corner, against the reference only. */
  function focusHabit(cmp, F, where) {
    const A = IST.Review.Coaching.analyse(cmp, [0, F.k], [F.k]), PT = IST.Review.CoachKB.PATTERNS;
    let top = null;
    // a habit in the half of the corner where most time went comes first
    const rank = (f) => f.cost + (PT[f.id].phase === where ? 10 : 0);
    A.sec.forEach((c, j) => {
      if (c.a < F.sec.a || c.a >= F.sec.b) return;
      A.laps[F.k][j].found.forEach((f) => (!top || rank(f) > rank(top)) && (top = f));
    });
    return top && top.cost > 0.02 ? top : null;
  }
  /**
   * The looped corner in two lines: where the time went (entry or exit), then the habit behind it
   * with the cue to try, from the Coaching tab's patterns. With no habit found, the balance is the clue.
   */
  function focusBar() {
    const el = V.focusBar, F = V.focus;
    el.innerHTML = '';
    el.classList.toggle('hidden', !F);
    if (!F) return;
    const cmp = V.cmp, R = cmp.laps[0], L = cmp.laps[F.k], x = Fo.lost(cmp, F.k, F.w, F.w.b1), gap = Fo.brakeGap(cmp, F.k, F.w);
    let iMin = F.w.a;
    for (let i = F.w.a; i <= F.w.b1; i++) if (R.speed[i] < R.speed[iMin]) iMin = i;
    const inn = Fo.lost(cmp, F.k, F.w, iMin), out = x - inn;
    const head = [h('b', { class: x > 0.005 ? 'bad' : x < -0.005 ? 'good' : '' }, x > 0.005 ? 'loses ' + x.toFixed(2) + ' s' : x < -0.005 ? 'gains ' + (-x).toFixed(2) + ' s' : 'matches the reference'), ' through ' + F.sec.name];
    if (x > 0.03) head.push(Math.abs(inn - out) < 0.3 * x ? ', in and out alike' : inn > out ? ', most of it on the way in' : ', most of it on the way out', ' (' + fmtS(inn) + ' to the apex, ' + fmtS(out) + ' after)');
    if (Math.abs(gap) >= 3) head.push('. Brakes ' + Math.round(Math.abs(gap)) + ' m ' + (gap > 0 ? 'later' : 'earlier'));
    const bal = Fo.balance(cmp, F.k, F.w), bp = balPhrase(bal);
    const habit = x > 0.03 && R.brake && R.throttle ? focusHabit(cmp, F, inn > out ? 'entry' : 'exit') : null, P = habit && IST.Review.CoachKB.PATTERNS[habit.id];
    let fix = null, cue = null, ln = null;
    if (P) {
      // only the balance from the same half of the corner backs the habit up
      const near = { entry: ['entry', 'mid'], exit: ['mid', 'exit'] }[P.phase];
      const hb = balPhrase((bal || []).filter((b) => !near || near.includes(b.phase)));
      fix = h('p', { class: 'rv-focus-fix' }, h('b', null, P.title + '. '), habit.ev ? habit.ev.replace(/\bref lap\b/g, 'ref') : '', hb.length ? ', with ' : '', ...hb, '.');
      cue = h('p', { class: 'rv-focus-cue' }, h('b', null, 'Try '), P.cue);
    } else if (x > 0.03 && (ln = Fo.line(cmp, F.k, F.w))) {
      // no pedal habit, but the line drifts from the reference's where the time went
      fix = h('p', { class: 'rv-focus-fix' }, h('b', null, LINE_TITLE[ln.id] + '. '), ln.ev + '.');
      cue = h('p', { class: 'rv-focus-cue' }, h('b', null, 'Try '), ln.cue);
    } else if (x > 0.03) {
      fix = h('p', { class: 'rv-focus-fix' }, 'No pedal or line habit stands out here', bp.length ? '; the car had ' : '', ...bp,
        bp.length ? '. Watch the Balance vs ref lane for where it starts.' : bal ? '. The difference is in the line or the speed carried: compare the Speed lane.' : '. Balance isn’t in both files.');
    }
    el.append(
      loopIcon(),
      h('div', { class: 'rv-focus-body' },
        h('p', { class: 'rv-focus-text' }, h('i', { class: 'rv-swatch', style: 'background:' + L.color }), lapTag(L.entry, L.lap.lapNo) + ' ', ...head, '.'), fix, cue),
      h('button', { class: 'btn small', title: 'Back to the whole lap (Esc)', onclick: () => clearFocus() }, 'Whole lap'));
  }

  // -------------------------------------------------------------- track map
  /** The map floats in the 3D view's top right: shown with a comparison, hidden under the Layers drawer or with M. */
  function mapCard() {
    const el = V.trackMap, show = !!V.cmp && !state.drawer && !state.mapFolded;
    el.classList.toggle('hidden', !show);
    if (!show) return V.map.cancel();
    const bar = V.stage.querySelector('.rv-toolbar');
    if (bar && bar.offsetHeight) el.style.top = bar.offsetTop + bar.offsetHeight + 6 + 'px';
    mapSize(true);
  }
  /** Shaped to the track (north up): at most about a fifth of the stage wide and 60 % of its height. */
  function mapSize(force) {
    if (!V || !V.cmp || V.trackMap.classList.contains('hidden') || state.mapFolded) return;
    const B = V.cmp.bounds, sw = V.stage.clientWidth, sh = V.stage.clientHeight;
    const asp = Math.max(0.3, Math.min(3, (B.y1 - B.y0) / Math.max(1, B.x1 - B.x0)));
    let w = Math.max(170, Math.min(280, sw * 0.21)), hh = w * asp;
    const maxH = Math.max(100, sh * 0.6 - 50);
    if (hh > maxH) (hh = maxH), (w = Math.max(120, hh / asp));
    w = Math.round(w);
    hh = Math.round(Math.max(90, hh));
    const key = w + 'x' + hh + ':' + V.cmp.n;
    if (!force && key === V.mapKey) return;
    V.mapKey = key;
    V.mapCanvas.style.width = w + 'px';
    V.mapCanvas.style.height = hh + 'px';
    V.map.set(V.cmp);
    mapTick();
  }
  function foldMap(on) {
    state.mapFolded = on;
    saveLayers();
    if (on && V.map) V.map.cancel();
    mapCard();
  }
  /** The cars and the highlighted complex. */
  function mapTick() {
    if (!V.map || !V.cmp || V.trackMap.classList.contains('hidden')) return;
    const f = state.cursorF;
    let cs = [];
    if (f >= 0) {
      const T = timeAt(V.cmp.laps[0].t, f);
      cs = V.cmp.laps.map((L, k) => ({ j: k ? indexAt(L.t, T) : f, color: L.color, ref: !k }));
    }
    V.map.update(f, cs);
  }
  function mapPreview(i) {
    V.mapPreview = i;
    V.traces.setPreview(i);
    mapTick();
  }

  /** A lap to compare: start line to start line, not through the pits. */
  const complete = (lap) => lap.kind === 'full' && !lap.pit;
  function selIndex(id) {
    // colour slot: the reference is 0, the rest in picked order
    if (id === state.refId) return 0;
    const others = state.sel.filter((x) => x !== state.refId);
    const i = others.indexOf(id);
    return i < 0 ? -1 : i + 1;
  }

  function readout() {
    const P = V.readout, cmp = V.cmp;
    const dAt = (L, i) => L.delta[i] - (V.focus ? L.delta[V.focus.w.a0] : 0); // from the loop's start in a corner comparison
    P.innerHTML = '';
    const i = state.cursor;
    P.append(h('h2', null, 'At cursor' + (i >= 0 ? ' · ' + Math.round(i * cmp.step) + ' m' : '')));
    if (i < 0) return P.append(h('p', { class: 'hint' }, 'Hover a line in the 3D view or the traces.'));
    const onMap = cmp.centre.source === 'map';
    const row = (L) => h('tr', null,
      h('td', { title: (vsMode() ? who(L.entry) + ', lap ' : 'Lap ') + L.lap.lapNo }, h('i', { class: 'rv-swatch', style: 'background:' + L.color }), lapTag(L.entry, L.lap.lapNo)),
      h('td', null, Math.round(L.speed[i] * 3.6)),
      h('td', null, L.throttle ? Math.round(L.throttle[i] * 100) : '–'),
      h('td', null, L.brake ? Math.round(L.brake[i] * 100) : '–'),
      h('td', null, L.gear ? Math.round(L.gear[i]) : '–'),
      onMap ? h('td', { title: 'From the track centre' }, Math.abs(L.off[i]) < 0.05 ? '0.0' : Math.abs(L.off[i]).toFixed(1) + (L.off[i] > 0 ? ' L' : ' R')) : null,
      h('td', { class: 'delta ' + (L === cmp.laps[0] ? 'flat' : dAt(L, i) > 0.005 ? 'bad' : dAt(L, i) < -0.005 ? 'good' : 'flat') }, L === cmp.laps[0] ? (state.solo ? '–' : 'ref') : U.signedSec(dAt(L, i)).replace(' s', '')));
    P.append(h('table', { class: 'grid rv-table' },
      h('thead', null, h('tr', null, [['Lap'], ['km/h', 'Speed'], ['Thr', 'Throttle pedal, %'], ['Brk', 'Brake pedal, %'], ['G', 'Gear']]
        .concat(onMap ? [['Ctr m', 'Distance from the track centre, metres, to the left (L) or right (R)']] : [], [['Δ s', 'Time behind (+) or ahead (−) of the reference lap at this point, seconds']])
        .map(([x, tip]) => h('th', null, U.term(x, tip))))),
      h('tbody', null, cmp.laps.map(row))));
    // the other lanes on screen, a column per lap
    const BASIC = new Set(['speed', 'delta', 'throttle', 'brake', 'gear']);
    const more = V.traces.values(i).filter((r) => !BASIC.has(r.key));
    if (more.length) {
      P.append(h('table', { class: 'grid rv-table rv-table-more' },
        h('thead', null, h('tr', null, h('th', null, 'Lane'), cmp.laps.map((L) => h('th', null, h('i', { class: 'rv-swatch', style: 'background:' + L.color }), lapTag(L.entry, L.lap.lapNo))))),
        h('tbody', null, more.map((r) => {
          const lane = Tr.LANES.find((l) => l.key === r.key);
          const name = [r.label, r.unit && !r.label.endsWith(' ' + r.unit) ? h('span', { class: 'muted' }, ' ' + r.unit) : null];
          return h('tr', null, h('td', null, U.term(name, lane && lane.title)), r.vals.map((v) => h('td', null, v)));
        }))));
    }
    const tg = tyreGrid(cmp.laps[0], i);
    if (tg) P.append(tg);
  }

  /** Tyres at the cursor for the reference lap: inner / mid / outer heat strips, mean and pressure. */
  function tyreGrid(L, i) {
    const bands = !!L.tLF_i;
    if (!bands && !L.tLF && !L.pLF) return null;
    const heat = (t) => {
      if (!isFinite(t)) return 'transparent';
      const f = Math.max(0, Math.min(1, (t - 60) / 50));
      const c = f < 0.5 ? Ly.mix(Ly.rgb(Th.sky), Ly.rgb(Th.butter), f * 2) : Ly.mix(Ly.rgb(Th.butter), Ly.rgb(Th.rose), (f - 0.5) * 2);
      return 'rgb(' + c.map((x) => Math.round(x * 255)).join(',') + ')';
    };
    const tyre = (w) => {
      const left = w[0] === 'L';
      // as seen from above: the outer edge of a left tyre is on the left
      const order = left ? ['o', 'm', 'i'] : ['i', 'm', 'o'];
      const cells = bands ? order.map((b) => {
        const t = L['t' + w + '_' + b][i];
        return h('i', { style: 'background:' + heat(t), title: { i: 'Inner', m: 'Middle', o: 'Outer' }[b] + ' ' + Math.round(t) + ' °C' });
      }) : [h('i', { style: 'background:' + heat(L['t' + w] ? L['t' + w][i] : NaN) })];
      const mean = L['t' + w] ? Math.round(L['t' + w][i]) + '°' : '–';
      return h('div', { class: 'rv-tyre' },
        h('div', { class: 'rv-tyre-name' }, w),
        L['t' + w] || bands ? h('div', { class: 'rv-tyre-heat' }, cells) : null,
        h('div', { class: 'rv-tyre-val' }, mean, L['p' + w] ? h('span', { class: 'muted' }, ' · ' + Math.round(L['p' + w][i]) + ' kPa') : null));
    };
    return h('div', { class: 'rv-tyres' },
      h('h2', null, state.solo ? 'Tyres' : 'Tyres · ref lap'),
      h('div', { class: 'rv-tyre-grid' }, ['LF', 'RF', 'LR', 'RR'].map(tyre)));
  }

  // ------------------------------------------------------------- lanes box
  const GROUPS = [['driving', 'Driving'], ['car', 'Car'], ['tyres', 'Tyres'], ['chassis', 'Chassis']];
  const PRESET_NAMES = [['basic', 'Basic', 'Speed, delta, pedals, steering and gear'], ['handling', 'Handling', 'The basics plus balance, yaw rate, sideslip and lateral g'],
    ['tyres', 'Tyres', 'Front and rear tyre lanes, wheel slip and brake'], ['all', 'All', 'Every lane this file has']];

  /** Lane label notes from the reference session's balance calibration. */
  function lanesLabels() {
    const s = refSession(), c = s && s.calib;
    state.lanes.labels = {};
    if (!c) return;
    if (c.rFromAy) state.lanes.labels.balance = 'Balance (from lateral g)';
    if (c.Gspread > 0.5) state.lanes.labels.balance = 'Balance (calibration uncertain)';
  }

  function lanesChanged() {
    saveLanes();
    if (!V) return;
    V.traces.setLanes(state.lanes);
    lanesBox();
    readout();
  }

  /**
   * Lanes: one line on top of the traces (a Lanes button with the count, what's on, and
   * the presets) and a foldout that opens upward over the 3D view with the full set,
   * a row per group. The traces stay in sight underneath, so each toggle shows at once;
   * Esc, Done or a press outside folds it away.
   */
  function lanesBox() {
    const P = V.lanesBox, cmp = V.cmp, L = state.lanes;
    const focusKey = document.activeElement && P.contains(document.activeElement) ? document.activeElement.dataset.k : null;
    P.innerHTML = '';
    const avail = (k) => Tr.available(cmp, k);
    const chip = (k, label, title, on, onclick, disabled) =>
      h('button', { class: 'seg-b' + (on ? ' on' : ''), 'data-k': k, 'aria-pressed': String(!!on), disabled: disabled || null, title: disabled ? 'Not in this file' : title, onclick }, label);
    const shown = Tr.LANES.filter((l) => !l.virtual && L.on.has(l.key) && avail(l.key));
    const tyresOk = avail('tyreTemp') || avail('tyrePress');
    const names = shown.map((l) => l.label).concat(tyresOk ? L.picks.map((k) => Tr.PICK_NAME[k] + (L.tyreMode === 'press' ? ' kPa' : ' °C')) : []);
    const open = !!V.lanesOpen;

    // the line
    P.append(
      h('button', { class: 'rv-lanes-toggle' + (open ? ' on' : ''), 'data-k': 'toggle', 'aria-expanded': String(open), 'aria-controls': 'rv-lanes-panel', title: open ? 'Fold the lane picker away (Esc)' : 'Choose which traces to show',
        onclick: () => setLanesOpen(!open) }, 'Lanes', h('span', { class: 'rv-lanes-n' }, String(names.length))),
      h('span', { class: 'rv-lanes-sum', title: names.join(', ') }, names.join(' · ') || 'None'),
      h('div', { class: 'seg rv-presets', role: 'group', 'aria-label': 'Lane presets' },
        PRESET_NAMES.map(([k, label, title]) => h('button', { class: 'seg-b', 'data-k': 'p-' + k, title, onclick: () => applyPreset(k) }, label))));

    // the foldout
    const rows = GROUPS.map(([g, name]) => {
      const chips = [];
      Tr.LANES.filter((l) => l.group === g && !l.virtual && !l.focus).forEach((l) => {
        chips.push(chip(l.key, l.label, l.title, L.on.has(l.key), () => {
          L.on.has(l.key) ? L.on.delete(l.key) : L.on.add(l.key);
          lanesChanged();
        }, !avail(l.key)));
        if (l.key === 'brake' && avail('abs')) chips.push(chip('abs', 'ABS on brake', 'Shade the brake lane where ABS acts, with a dashed line for the force it removed', L.abs, () => ((L.abs = !L.abs), lanesChanged())));
      });
      let extra = null;
      if (g === 'tyres') {
        const tOk = avail('tyreTemp'), pOk = avail('tyrePress');
        if (L.tyreMode === 'temp' && !tOk && pOk) L.tyreMode = 'press';
        extra = h('div', { class: 'rv-tyre-ctl' },
          tyrePicker(tyresOk),
          h('div', { class: 'seg', role: 'group', 'aria-label': 'Tyre value' },
            chip('temp', 'Temp', 'Surface temperature, °C', L.tyreMode === 'temp', () => ((L.tyreMode = 'temp'), lanesChanged()), !tOk),
            chip('press', 'Pressure', 'Hot pressure, kPa', L.tyreMode === 'press', () => ((L.tyreMode = 'press'), lanesChanged()), !pOk)),
          L.tyreMode === 'temp' ? h('div', { class: 'seg', role: 'group', 'aria-label': 'Tyre band' },
            [['avg', 'Avg', 'Mean of inner, middle and outer'], ['i', 'Inner', 'Inner edge'], ['m', 'Mid', 'Middle'], ['o', 'Outer', 'Outer edge']].map(([k, lab, t]) =>
              chip('b-' + k, lab, t, L.tyreBand === k, () => ((L.tyreBand = k), lanesChanged()), !tyresOk || (k !== 'avg' && !avail('tyreBands'))))) : null);
      }
      return h('div', { class: 'rv-lanes-row' },
        h('span', { class: 'rv-lanes-group' }, name),
        h('div', { class: 'rv-lanes-cells' }, h('div', { class: 'seg rv-chips', role: 'group', 'aria-label': name + ' lanes' }, chips), extra));
    });
    P.append(h('div', { class: 'rv-lanes-panel' + (open ? '' : ' hidden'), id: 'rv-lanes-panel', role: 'dialog', 'aria-label': 'Choose trace lanes' },
      h('div', { class: 'rv-lanes-panel-head' },
        h('span', { class: 'rv-lanes-panel-title' }, 'Trace lanes'),
        h('span', { class: 'muted' }, 'Changes show on the traces as you pick'),
        h('button', { class: 'btn small', 'data-k': 'done', onclick: () => setLanesOpen(false) }, 'Done')),
      rows));
    if (focusKey) {
      const el = P.querySelector('[data-k="' + focusKey + '"]');
      if (el) el.focus();
    }
  }
  function setLanesOpen(open) {
    if (!V) return;
    V.lanesOpen = open;
    lanesBox();
    if (open && !V.popAway) {
      // fold away on a press anywhere outside the bar and its panel
      V.popAway = (e) => !e.target.closest('.rv-lanebar') && setLanesOpen(false);
      document.addEventListener('pointerdown', V.popAway, true);
    } else if (!open && V.popAway) {
      document.removeEventListener('pointerdown', V.popAway, true);
      V.popAway = null;
    }
  }

  /** Top-down car: four wheels and the four edges between them. Click to add or remove a tyre lane. */
  function tyrePicker(enabled) {
    const L = state.lanes;
    const btn = (k, cls) => h('button', {
      class: 'rv-pick ' + cls + (L.picks.indexOf(k) >= 0 ? ' on' : ''), 'aria-pressed': String(L.picks.indexOf(k) >= 0), disabled: enabled ? null : true,
      title: enabled ? Tr.PICK_NAME[k] + (k.length === 2 ? ' tyre' : ' (mean of two)') : 'Not in this file', 'aria-label': Tr.PICK_NAME[k] + ' tyre lane',
      onclick: () => {
        const at = L.picks.indexOf(k);
        at >= 0 ? L.picks.splice(at, 1) : L.picks.push(k);
        lanesChanged();
      },
    });
    return h('div', { class: 'rv-picker', role: 'group', 'aria-label': 'Tyre lanes' },
      btn('LF', 'w lf'), btn('front', 'e ef'), btn('RF', 'w rf'),
      btn('left', 'e el'), h('i', { class: 'rv-pick-body' }), btn('right', 'e er'),
      btn('LR', 'w lr'), btn('rear', 'e eb'), btn('RR', 'w rr'));
  }

  function applyPreset(k) {
    const p = Tr.PRESETS[k];
    state.lanes.on = new Set(p.on);
    state.lanes.picks = p.picks.slice();
    lanesChanged();
  }

  // ---------------------------------------------------------- layers drawer
  const paintOk = (k) => {
    const d = Ly.PAINTS.find((x) => x.key === k);
    return !!d && V && V.cmp && d.needs.every((c) => hasCh(V.cmp, c)) && (!d.cmp || V.cmp.laps.length > 1);
  };
  const fenceOk = (k) => {
    const d = Ly.FENCES.find((x) => x.key === k);
    return !!d && V && V.cmp && d.needs.every((c) => hasCh(V.cmp, c)) && (!d.cmp || V.cmp.laps.length > 1);
  };

  /**
   * The one lap the Delta fence draws (several gaps stacked on the lines would be unreadable):
   * the lap picked in Whose, or with Whose on all laps the first one compared. -1 when Whose
   * is the reference or none.
   */
  function deltaLap() {
    const cmp = V && V.cmp, o = state.opts.inputs;
    if (!cmp || cmp.laps.length < 2) return -1;
    if (o === 'all') return 1;
    const k = o.startsWith('lap') ? +o.slice(3) : 0;
    return k > 0 && k < cmp.laps.length ? k : -1;
  }

  function setDrawer(open) {
    state.drawer = open;
    if (!V) return;
    V.drawer.classList.toggle('hidden', !open);
    // below the toolbar, however many rows it wraps to, so the Layers button stays reachable
    const bar = V.stage.querySelector('.rv-toolbar');
    if (bar) V.drawer.style.top = bar.offsetTop + bar.offsetHeight + 8 + 'px';
    V.stage.classList.toggle('rv-drawer-open', open);
    V.layersBtn.classList.toggle('on', open);
    V.layersBtn.setAttribute('aria-expanded', String(open));
    if (V.cmp) mapCard();
    dirty();
  }

  function layersChanged() {
    saveLayers();
    restyle();
  }

  /** The scene's layer options from the page state. */
  function layerOpts() {
    const o = state.opts;
    return {
      fences: V.fences, lean: o.lean, fenceH: V.closeUp ? 3.5 : 0, closeUp: V.closeUp,
      paint: paintOk(o.paint) ? o.paint : 'lap', fence: fenceOk(o.fence) ? o.fence : 'inputs', absTint: o.absTint, markers: markerKinds(), gears: markerOn('gears'),
      attitude: attitudeOn(), attScale: o.attScale, deltaLap: deltaLap(),
    };
  }

  /**
   * A Layers change: swap the scene's layer meshes (cached per choice) and the legend.
   * The comparison, the static scene, the map tiles and the panels stay as they are.
   */
  function restyle() {
    if (!V || !V.cmp) return;
    V.markerKinds = markerKinds();
    legend();
    if (V.scene) {
      V.closeUp = V.cam.mode !== 'orbit';
      V.scene.setLayers(layerOpts());
    }
    dirty();
  }

  function drawerBody() {
    const D = V.drawer, cmp = V.cmp, o = state.opts;
    D.innerHTML = '';
    V.stage.classList.toggle('rv-drawer-open', state.drawer);
    const radio = (name, d, cur, ok, onPick, swatch) => {
      const input = h('input', { type: 'radio', name, value: d.key, checked: d.key === cur, disabled: ok ? null : true });
      input.addEventListener('change', () => onPick(d.key));
      return h('label', { class: 'view-check rv-radio' + (ok ? '' : ' off'), title: ok ? d.title : 'Not in this file' }, input,
        swatch ? h('i', { class: 'rv-grad', style: 'background:' + swatch }) : null, d.label);
    };
    const cur = (list, k, ok) => (ok(k) ? k : list[0].key);
    // 1. line colour
    D.append(h('h2', null, 'Line colour'),
      h('div', { class: 'rv-radios' }, Ly.PAINTS.map((d) => radio('rv-paint', d, cur(Ly.PAINTS, o.paint, paintOk), paintOk(d.key), (k) => ((o.paint = k), layersChanged()),
        d.legend ? d.legend.css : 'linear-gradient(90deg, ' + Th.laps[0] + ' 33%, ' + Th.laps[1] + ' 33% 66%, ' + Th.laps[2] + ' 66%)'))));
    // 2. fence
    const absOk = hasCh(cmp, 'absActive');
    const absBox = h('input', { type: 'checkbox', checked: o.absTint, disabled: absOk ? null : true });
    absBox.addEventListener('change', () => ((o.absTint = absBox.checked), layersChanged()));
    D.append(h('h2', null, 'Fence'),
      h('div', { class: 'rv-radios' }, Ly.FENCES.map((d) => radio('rv-fence', d, cur(Ly.FENCES, o.fence, fenceOk), fenceOk(d.key), (k) => ((o.fence = k), layersChanged())))),
      h('label', { class: 'rv-field', title: 'Whose fence, line colour and markers to draw: every lap or one' }, h('span', null, 'Whose'), V.inputs),
      check('Steering lean', 'lean', 'Lean the fences toward the steering input', restyle),
      h('label', { class: 'view-check' + (absOk ? '' : ' off'), title: absOk ? 'Stripe the brake fence darker where ABS was cutting force' : 'Not in this file' }, absBox, 'ABS tint'));
    // 3. markers
    const kindsIn = new Set();
    cmp.laps.forEach((L) => (L.events || []).forEach((e) => kindsIn.add(e.kind)));
    D.append(h('h2', null, 'Markers'),
      h('div', { class: 'rv-radios' }, Ly.MARKERS.map((m) => {
        const ok = m.kinds ? m.kinds.some((k) => kindsIn.has(k)) : (m.needs || []).every((c) => hasCh(cmp, c));
        const box = h('input', { type: 'checkbox', checked: markerOn(m.key), disabled: ok ? null : true });
        box.addEventListener('change', () => {
          box.checked ? o.markers.add(m.key) : o.markers.delete(m.key);
          layersChanged();
        });
        return h('label', { class: 'view-check' + (ok ? '' : ' off'), title: ok ? m.title : m.kinds ? 'None on these laps' : 'Not in this file' }, box,
          h('i', { class: 'rv-glyph' + (m.kinds && !m.pip ? ' bar' : ''), style: 'background:' + (m.color || Th.butter) }), m.label);
      })));
    if (hasCh(cmp, 'vx') && hasCh(cmp, 'vy')) {
      const att = h('select', { 'aria-label': 'Attitude angle scale' }, [[1, '×1 (true)'], [2, '×2'], [4, '×4']].map(([v, l]) => h('option', { value: v, selected: v === o.attScale }, l)));
      att.addEventListener('input', () => ((o.attScale = +att.value), layersChanged()));
      D.append(h('label', { class: 'rv-field', title: 'Exaggerate the drawn slip angle (arrows and the yawed cars). Real slip is a few degrees' }, h('span', null, 'Attitude angle'), att));
    }
    // balance cues on the cars' info cards: each can go if it's too much to read
    if (hasCh(cmp, 'us')) {
      D.append(h('h2', null, 'Info card'),
        check('Lock pointer', 'cardGhost', 'With more lock than the car turned for, a hollow ' + Th.names.sky + ' pointer on the wheel marks the lock it was turning to', dirty),
        check('Steering arc', 'cardArc', 'Beside the pedals: the path your lock asks for (dashed) and the path the car drove (solid), ' + Th.names.sky + ' when running wide, ' + Th.names.peach + ' when turning in more', dirty),
        check('Attention outline', 'cardCue', 'When the balance goes off, outline what was in use: the brake, the throttle, or the wheel mid-corner', dirty));
    }
    // 4. view
    const elev = h('select', { 'aria-label': 'Elevation scale' }, [[1, '×1'], [2, '×2'], [4, '×4'], [8, '×8']].map(([v, l]) => h('option', { value: v, selected: v === o.exag }, l)));
    elev.addEventListener('input', () => {
      o.exag = +elev.value;
      saveLayers();
      rebuild(true);
    });
    const motion = h('select', { 'aria-label': 'Body motion scale' }, [[0, 'Off'], [1, '×1 (true)'], [3, '×3'], [6, '×6']].map(([v, l]) => h('option', { value: v, selected: v === o.motion }, l)));
    motion.addEventListener('input', () => ((o.motion = +motion.value), saveLayers(), dirty()));
    D.append(h('h2', null, 'View'),
      check('Cars', 'cars', 'A car for each lap where it was at the reference’s time, with the gap', dirty),
      check('Wheel data', 'wheels', 'On the cars’ wheels: each tyre’s tread is coloured by its temperature (inner, middle and outer where the file has them): blue below 70 °C, glowing red from 85 °C, brightest at 115 °C. A rim turns rose while that wheel is locking and mint while it spins up. The wheels always turn at their own speed, so a locked one stops', dirty),
      check('Passthru', 'passthru', 'See the wheels through the body: wherever a car’s bodywork hides a wheel, it is drawn faint, so closed-wheel cars show their tyre colours too', dirty),
      h('label', { class: 'rv-field', title: 'How far the cars’ bodies dive, squat, roll and heave on their wheels. From ride heights when the file has them, else estimated from g. Real movement is a degree or two' }, h('span', null, 'Body motion'), motion),
      mapCheck(),
      h('label', { class: 'rv-field' }, h('span', null, 'Elevation'), elev),
      h('button', { class: 'btn ghost small rv-fit-btn', onclick: () => { V.traces.zoom(); frameAll(); } }, 'Fit view'));
  }

  /** Bottom-right key for what the line colour and the fence mean right now. */
  function legend() {
    const E = V.legend, o = state.opts;
    E.innerHTML = '';
    const item = (cls, text, style, title) => h('span', { title: title || null }, h('i', { class: 'rv-key ' + cls, style: style || null }), text);
    const paint = paintOk(o.paint) ? Ly.PAINTS.find((x) => x.key === o.paint) : null;
    if (paint && paint.legend) {
      E.append(h('span', { class: 'rv-legend-grad' }, h('b', null, paint.legend.lo), h('i', { class: 'rv-grad wide', style: 'background:' + paint.legend.css }), h('b', null, paint.legend.hi)));
    }
    const fence = fenceOk(o.fence) ? o.fence : 'inputs';
    if (fence === 'inputs') {
      E.append(item('rv-key-thr', 'Throttle'), item('rv-key-brk', 'Brake'));
      if (o.absTint && hasCh(V.cmp, 'absActive')) E.append(item('rv-key-abs', 'ABS'));
    } else if (fence === 'balance') E.append(item('', 'Understeer', 'background:' + Th.sky), item('', 'Oversteer', 'background:' + Th.peach));
    else if (fence === 'grip') E.append(item('', 'Grip used', 'background:' + Th.butter), item('', 'Over 100 %', 'background:' + Th.rose));
    else if (fence === 'delta') {
      const k = deltaLap(), L = k > 0 ? V.cmp.laps[k] : null;
      if (!L) E.append(h('span', { class: 'rv-legend-note' }, 'Delta: pick a lap other than the reference in Whose'));
      else {
        let big = 0.05;
        for (let i = 0; i < V.cmp.n; i++) big = Math.max(big, Math.abs(L.delta[i]));
        const end = L.delta[V.cmp.n - 1];
        E.append(h('span', { class: 'rv-legend-grad', title: 'Fence height: Lap ' + L.lap.lapNo + '’s gap to the reference, full height = ' + big.toFixed(3) + ' s. Fill: gaining (' + Th.names.mint + ') or losing (' + Th.names.rose + ') time there' },
          h('b', null, 'L' + L.lap.lapNo + ' gap 0–' + big.toFixed(2) + ' s · gaining'),
          h('i', { class: 'rv-grad wide', style: 'background:linear-gradient(90deg, ' + Th.mint + ', ' + Th.neutral + ', ' + Th.rose + ')' }), h('b', null, 'losing')),
          h('span', { class: 'rv-legend-note' }, (end >= 0 ? '+' : '−') + Math.abs(end).toFixed(3) + ' s at the line'));
        if (V.cmp.laps.length > 2 && state.opts.inputs === 'all') {
          E.append(h('span', { class: 'rv-legend-note', title: 'With 3 or more laps the Delta fence shows one: pick which in Layers → Whose' }, 'one lap at a time: choose in Whose'));
        }
      }
    }
    if (fence !== 'none' || paint) E.append(item('rv-key-cap', 'Lap colour', null, paint ? 'Painted lines keep an edge in their lap’s colour' : 'Each fence is edged in its lap’s colour'));
    if (markerOn('gears')) E.append(item('rv-key-gear', 'Gear change'));
    if (attitudeOn()) {
      E.append(h('span', { class: 'rv-legend-grad', title: 'Attitude wedges: slip angle against this session’s usual at that lateral g' + (o.attScale > 1 ? ' (drawn ×' + o.attScale + ')' : '') },
        h('b', null, 'Less rotation'), h('i', { class: 'rv-grad wide', style: 'background:linear-gradient(90deg, ' + Th.sky + ', ' + Th.neutral + ' 35% 50%, ' + Th.peach + ' 75%, ' + Th.rose + ')' }), h('b', null, 'More')));
    }
  }

  // ---------------------------------------------------------------- 3D life
  function start() {
    V.R = IST.Review.GL.create(V.glEl);
    V.texCache = new Map(); // map tile textures, kept across scene rebuilds (freed with the GL context)
    V.cam = IST.Review.Camera.create();
    V.ov = IST.Review.Overlay.create();
    V.traces = IST.Review.Traces.create(V.tracesEl, { onCursor: setCursor, onRange: frameRange, onReset: () => (V && V.focus ? clearFocus() : frameAll()), fit: () => (V ? V.tracesWrap.clientHeight - 2 : 0) });
    V.map = IST.Review.TrackMap.create(V.mapCanvas, { onPreview: mapPreview, onPick: (i) => setCursor(i) });
    if (!V.R) {
      V.stage.append(h('div', { class: 'rv-nogl' }, 'WebGL isn’t available in this browser, so the 3D view is off. The traces still work.'));
    } else {
      V.detach = V.cam.attach(V.glEl, dirty);
      V.glEl.addEventListener('pointermove', hover);
      V.carMesh = V.R.dynamic('tris');
      V.wheelMesh = V.R.dynamic('tris');
      V.shadowMesh = V.R.dynamic('tris');
      // refilled every frame, so kept: a fresh list each time is megabytes of garbage a second
      V.carVerts = IST.Review.GL.Verts();
      V.wheelVerts = IST.Review.GL.Verts();
      V.shadowVerts = IST.Review.GL.Verts();
    }
    // capture phase, as on Stats: a modal is still open here, so the Esc that closes it doesn't also leave the page
    V.onKey = onKey;
    window.addEventListener('keydown', onKey, true);
    if (window.ResizeObserver) {
      V.ro = new ResizeObserver(() => {
        if (V && V.R) V.R.resize();
        if (V) V.traces.draw();
        if (V) pipPlace();
        if (V) mapSize();
        dirty();
      });
      V.ro.observe(V.stage);
      V.ro.observe(V.tracesWrap);
    }
    rebuild(false, true);
    if (state.camMode && state.camMode !== 'orbit') setCam(state.camMode);
    let last = performance.now();
    const loop = (ts) => {
      if (!V) return;
      const dt = Math.min(0.1, Math.max(0, (ts - last) / 1000));
      last = ts;
      if (state.playing) advance(dt);
      // a follow camera that has settled on a still car needs no new frames
      if (V.dirty || (V.cam.mode !== 'orbit' && V.cam.moving) || state.playing || V.cam.animating() || V.fading > 0) draw(dt);
      V.raf = requestAnimationFrame(loop);
    };
    V.raf = requestAnimationFrame(loop);
  }

  function rebuild(keepCam, first) {
    if (!V) return;
    const prevN = V.cmp && V.cmp.n;
    V.cmp = comparison();
    if (!V.cmp) return;
    if (V.cmp.n !== prevN) V.range = null;
    if (state.cursor >= V.cmp.n) state.cursor = state.cursorF = -1;
    V.fences = inputOptions();
    lanesLabels();
    lapList();
    lanesBox();
    drawerBody();
    legend();
    V.traces.set(V.cmp, state.lanes);
    V.traces.setCursor(state.cursor);
    readout();
    conditions();
    mapStatus();
    pipCard();
    cornerBar();
    mapCard();
    if (V.R) {
      if (V.scene) V.scene.dispose();
      // close-up cameras sit a few metres off the road: low fences there, tall ones for the overview
      V.closeUp = V.cam.mode !== 'orbit';
      const map = state.opts.map && V.cmp.laps[0].entry.s.map;
      V.scene = IST.Review.Scene.build(V.R, V.cmp, Object.assign({ exag: state.opts.exag, map: !!map }, layerOpts()));
      V.markerKinds = markerKinds();
      V.noImagery = false;
      if (map) {
        IST.Review.MapLayer.build(V.R, V.scene, V.cmp, map.geo, (err) => {
          if (err && V) (V.noImagery = true), mapStatus();
          dirty();
        }, { texCache: V.texCache });
      }
      if (first || !keepCam) {
        if (first || !V.framed) V.cam.frame(V.scene.size, V.glEl.clientWidth, V.glEl.clientHeight);
        V.framed = true;
      }
    }
    dirty();
  }

  // keep drawing a moment after a change so labels finish fading
  const dirty = () => V && ((V.dirty = true), (V.fading = 0.6));

  /** Fly the 3D view to the stretch of track between indices a and b (a drag on the traces). */
  function frameRange(a, b) {
    if (!V || !V.scene) return;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    V.scene.base.forEach((P) => {
      for (let i = a; i <= b; i++) {
        x0 = Math.min(x0, P[i * 3]);
        x1 = Math.max(x1, P[i * 3]);
        y0 = Math.min(y0, P[i * 3 + 1]);
        y1 = Math.max(y1, P[i * 3 + 1] + V.scene.fenceH);
        z0 = Math.min(z0, P[i * 3 + 2]);
        z1 = Math.max(z1, P[i * 3 + 2]);
      }
    });
    const extent = Math.max(40, x1 - x0, z1 - z0, (y1 - y0) * 1.5);
    setCam('orbit');
    V.cam.flyTo([(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2], V.cam.fitDist(extent, V.glEl.clientWidth, V.glEl.clientHeight));
    V.range = [a, b];
    dirty();
  }

  /** Back to the whole track. */
  function frameAll() {
    if (!V || !V.scene) return;
    setCam('orbit');
    V.cam.flyTo([0, 0, 0], V.cam.fitDist(V.scene.size, V.glEl.clientWidth, V.glEl.clientHeight));
    V.range = null;
    if (V.cornerOn != null) markCorner(null);
    dirty();
  }

  function setCursor(i) {
    if (!V || !V.cmp) return;
    state.cursor = i;
    state.cursorF = i;
    if (state.playing) state.playT = V.cmp.laps[0].t[Math.max(0, i)];
    V.traces.setCursor(i);
    readout();
    dirty();
  }

  function setCam(mode) {
    if (!V) return;
    if (mode !== 'orbit' && state.cursor < 0) setCursor(0);
    state.camMode = mode;
    V.cam.setMode(mode);
    if (V.scene && V.closeUp !== (mode !== 'orbit')) restyle();
    V.camSeg.querySelectorAll('.seg-b').forEach((x, k) => x.classList.toggle('on', IST.Review.Rigs.MODES[k][0] === mode));
    V.hint.textContent = mode === 'orbit' ? HINTS.orbit : HINTS.follow;
    dirty();
  }

  function setPlaying(on) {
    state.playing = on;
    if (on && V && V.cmp) {
      if (state.cursor < 0 || state.cursor >= V.cmp.n - 1) state.cursor = state.cursorF = 0;
      if (V.focus && (state.cursor < V.focus.w.a0 || state.cursor >= V.focus.w.b1)) state.cursor = state.cursorF = V.focus.w.a0;
      state.playT = timeAt(V.cmp.laps[0].t, state.cursorF);
    }
    if (V) V.play.textContent = on ? 'Pause' : 'Play';
    if (V && V.rain) V.rain.classList.toggle('falling', on);
  }

  /** Fractional grid index where times t reach T (t rises along the lap). */
  function indexAt(t, T) {
    const n = t.length;
    if (T <= t[0]) return 0;
    if (T >= t[n - 1]) return n - 1;
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (t[m] <= T) lo = m;
      else hi = m;
    }
    return lo + (T - t[lo]) / Math.max(1e-6, t[hi] - t[lo]);
  }
  function timeAt(t, f) {
    const i = Math.max(0, Math.min(t.length - 2, Math.floor(f)));
    return t[i] + (t[i + 1] - t[i]) * (f - i);
  }

  function advance(dt) {
    const ref = V.cmp.laps[0];
    state.playT += dt * state.rate;
    if (state.playT >= ref.lap.time) state.playT = 0;
    if (V.focus) {
      // hold a moment at the end of the corner so the final gaps can be read, then go round again
      const t0 = ref.t[V.focus.w.a0], t1 = ref.t[V.focus.w.b1];
      if (state.playT < t0) state.playT = t0;
      if (state.playT >= t1) {
        state.playT = t1;
        if ((V.loopHold = (V.loopHold || 0) + dt) > 0.8) (V.loopHold = 0), (state.playT = t0);
      }
    }
    // the 3D view follows the exact time; the traces and readout take whole metres
    state.cursorF = indexAt(ref.t, state.playT);
    const i = Math.round(state.cursorF);
    if (i !== state.cursor) {
      state.cursor = i;
      V.traces.setCursor(i);
      if ((V.readoutT = (V.readoutT || 0) + dt) > 0.1) {
        V.readoutT = 0;
        readout();
      }
    }
  }

  /** Each lap's car where it was when the reference reached the cursor. */
  function cars() {
    const cmp = V.cmp, f = Math.max(0, state.cursorF), T = timeAt(cmp.laps[0].t, f), attitude = attitudeOn();
    return cmp.laps.map((L, k) => {
      const j = k ? indexAt(L.t, V.focus ? Fo.timeOn(cmp, k, V.focus.w, T) : T) : f;
      const travel = IST.Review.Rigs.pose(V.scene, k, j);
      let pose = travel, slip = NaN;
      if (attitude) {
        // yaw the car by its slip angle so it points where its nose did, not down its path
        // (blended between samples, like the position, so it doesn't tick at speed)
        const j0 = Math.min(cmp.n - 2, Math.floor(j)), s0 = Ly.nose(L, j0), s1 = Ly.nose(L, j0 + 1);
        slip = isFinite(s0) && isFinite(s1) ? s0 + (s1 - s0) * (j - j0) : Ly.nose(L, Math.round(j));
        if (isFinite(slip)) {
          const a = Math.max(-80, Math.min(80, (slip * 180) / Math.PI * state.opts.attScale)) * (Math.PI / 180), c = Math.cos(a), s2 = Math.sin(a);
          const F = pose.fwd, Lf = pose.left;
          pose = { p: pose.p, fwd: [F[0] * c + Lf[0] * s2, 0, F[2] * c + Lf[2] * s2], left: [Lf[0] * c - F[0] * s2, 0, Lf[2] * c - F[2] * s2] };
        }
      }
      const st = stance(L, k, j, pose), cr = IST.Review.Stance.crash(L, j);
      // a crash or spin: the whole car turns to how the file says it lay, wheels and all
      if (cr) Object.assign(st, IST.Review.Stance.tumble(travel.fwd, travel.left, st.road, st.body, cr, IST.Review.Cars.model(st.kind)));
      return Object.assign({ k, j, pose, gapM: (f - j) * cmp.step, slip }, st);
    });
  }

  const carKinds = new WeakMap(); // comparison lap -> car type, from its session's car name
  function kindOf(L) {
    if (!carKinds.has(L)) {
      const e = state.laps.find((x) => x.lap === L.lap);
      carKinds.set(L, IST.Review.Cars.kindOf(e && e.s.meta.car));
    }
    return carKinds.get(L);
  }
  /**
   * The car's axes on the road (tilted to the slope of its line) and its body's on top
   * (dive, roll and heave from Stance, drawn at the Body motion scale), plus what the
   * model shows: front wheel angle, brake lights and what each wheel is doing.
   */
  function stance(L, k, j, pose) {
    const M = IST.Review.M3.v, P = V.scene.base[k], n = V.cmp.n, kind = kindOf(L), m = IST.Review.Cars.model(kind);
    // slope between the axles, as drawn (so it follows the Elevation scale)
    const half = m.wheelbase / 2 / V.cmp.step, a = Math.max(0, j - half), b = Math.min(n - 1, j + half);
    const ya = IST.Review.Rigs.pose(V.scene, k, a).p[1], yb = IST.Review.Rigs.pose(V.scene, k, b).p[1];
    const f = M.norm([pose.fwd[0], (yb - ya) / Math.max(0.5, (b - a) * V.cmp.step), pose.fwd[2]]);
    const l = pose.left, u = M.norm(M.cross(f, l));
    const p = [pose.p[0], pose.p[1] - V.scene.lift(k) + 0.02, pose.p[2]];
    const road = { p, f, u, l };
    const g = state.opts.motion, lim = (x, m2) => Math.max(-m2, Math.min(m2, x));
    const st = g ? IST.Review.Stance.at(L, j, kind, V.cmp.step) : { dive: 0, roll: 0, heave: 0 };
    const dv = lim(st.dive * g, 0.14), rl = lim(st.roll * g, 0.2), hv = lim(st.heave * g, 0.05);
    const cd = Math.cos(dv), sd = Math.sin(dv), cr = Math.cos(rl), sr = Math.sin(rl);
    const bf = M.add(M.scale(f, cd), M.scale(u, -sd)), u1 = M.add(M.scale(u, cd), M.scale(f, sd));
    const body = { p: M.add(p, M.scale(u, hv)), f: bf, l: M.add(M.scale(l, cr), M.scale(u1, sr)), u: M.add(M.scale(u1, cr), M.scale(l, -sr)) };
    const i = Math.max(0, Math.min(n - 2, Math.floor(j))), r = Math.max(0, Math.min(1, j - i));
    const steer = L.steer ? lim((L.steer[i] + (L.steer[i + 1] - L.steer[i]) * r) / 13, 0.6) : 0;
    return { kind, road, body, steer, braking: !!L.brake && L.brake[Math.round(j)] > 0.03, wheels: IST.Review.Stance.wheels(L, j, V.cmp.step, m.radii) };
  }

  function draw(dt) {
    dt = dt || 0.016;
    V.dirty = false;
    V.fading = Math.max(0, (V.fading || 0) - dt);
    pipTick();
    cornerTick();
    mapTick();
    const W = V.glEl.clientWidth, H = V.glEl.clientHeight;
    if (!V.R || !V.scene || !W || !H) return;
    V.R.resize();
    const C = state.cursorF >= 0 ? cars() : [];
    if (V.cam.mode !== 'orbit') {
      const f = Math.max(0, state.cursorF);
      const rig = IST.Review.Rigs.rig(V.cam.mode, { pose: IST.Review.Rigs.pose(V.scene, 0, f), f, cmp: V.cmp, scene: V.scene, user: V.cam.user });
      rig.cut = rig.key !== V.rigKey;
      V.rigKey = rig.key;
      V.cam.follow(rig, dt);
    } else V.rigKey = null;
    const m = V.cam.matrices(W, H);
    V.vp = m.vp;
    // where the followed car is drawn: what a drag in the Top camera turns the view round
    const at = C.length ? M.project(m.vp, C[0].pose.p[0], C[0].pose.p[1], C[0].pose.p[2], W, H) : null;
    V.cam.pivot = at && at.w > 0 ? [at.x, at.y] : null;
    // close up, the coarse satellite layer is only a blur beside the sharp corridor:
    // stop drawing it (with a gap between the two distances so it doesn't flicker)
    if (m.dist < COARSE_HIDE) V.hideCoarse = true;
    else if (m.dist > COARSE_SHOW) V.hideCoarse = false;
    const items = (V.hideCoarse ? V.scene.items.filter((it) => !it.coarse) : V.scene.items).concat(V.scene.layerItems);
    if (state.opts.cars && C.length) {
      const Vt = V.carVerts, Sh = V.shadowVerts, Wv = V.wheelVerts, Cars = IST.Review.Cars, xr = !!state.opts.passthru;
      Vt.reset();
      Sh.reset();
      Wv.reset();
      C.forEach((c) => {
        const md = Cars.model(c.kind);
        Cars.emit(Vt, md, c.road, c.body, IST.Review.GL.rgb(V.cmp.laps[c.k].color), { steer: c.steer, brake: c.braking, wheels: c.wheels, tint: state.opts.wheels, wheelsTo: xr ? Wv : null });
        Cars.shadow(Sh, md, c.ground || c.road);
      });
      V.carMesh.set(Vt.data());
      V.shadowMesh.set(Sh.data());
      // passthru: the wheels first, then the body faint wherever it hides them
      if (xr) V.wheelMesh.set(Wv.data()), items.push({ mesh: V.wheelMesh, lit: true });
      items.push({ mesh: V.carMesh, lit: true, xray: xr ? { mesh: V.wheelMesh, alpha: 0.2 } : null }, { mesh: V.shadowMesh, lit: false, blend: true, lift: 4 });
    }
    V.R.draw(m.vp, m.eye, items, { near: m.fog.near, far: m.fog.far, color: IST.Review.GL.rgb(Th.deep) });

    const c = V.overlay, dpr = Math.min(2, window.devicePixelRatio || 1);
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) {
      c.width = Math.round(W * dpr);
      c.height = Math.round(H * dpr);
    }
    const g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    V.ov.draw(g, W, H, {
      vp: m.vp, scene: V.scene, cmp: V.cmp, cursorF: state.cursorF, cars: state.opts.cars ? C : [], gaps: C.map((c) => c.gapM), range: V.range,
      gears: markerOn('gears'), tags: markerOn('tags'), attitude: attitudeOn(), fences: V.fences, markers: V.markerKinds, chipsBeside: V.cam.mode === 'top', dt,
      card: { ghost: state.opts.cardGhost, arc: state.opts.cardArc, cue: state.opts.cardCue }, zero: V.focus ? V.focus.w.a0 : -1,
    });
  }

  /** Hovering near a line moves the cursor there (orbit only: a following camera would chase the mouse). */
  function hover(e) {
    if (!V || !V.vp || V.cam.mode !== 'orbit' || V.cam.dragging() || state.playing) return;
    const r = V.glEl.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    const W = r.width, H = r.height;
    let best = -1, bd = 26 * 26;
    const n = V.cmp.n, stepI = Math.max(1, Math.round(2 / V.cmp.step));
    V.scene.base.forEach((P) => {
      for (let i = 0; i < n; i += stepI) {
        const p = M.project(V.vp, P[i * 3], P[i * 3 + 1], P[i * 3 + 2], W, H);
        if (p.w <= 0) continue;
        const d = (p.x - mx) * (p.x - mx) + (p.y - my) * (p.y - my);
        if (d < bd) (bd = d), (best = i);
      }
    });
    if (best >= 0 && best !== state.cursor) setCursor(best);
  }

  function onKey(e) {
    if (root().classList.contains('hidden') || !V || e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (!document.getElementById('modal').classList.contains('hidden')) return;
    const modes = IST.Review.Rigs.MODES.map((m) => m[0]);
    const digit = /^Digit([1-9])$/.exec(e.code);
    if (e.code === 'Space') {
      e.preventDefault();
      setPlaying(!state.playing);
    } else if (digit && modes[digit[1] - 1]) setCam(modes[digit[1] - 1]);
    else if (e.code === 'KeyC') setCam(modes[(modes.indexOf(V.cam.mode) + 1) % modes.length]);
    else if (e.code === 'KeyL') setDrawer(!state.drawer);
    else if (e.code === 'KeyM') foldMap(!state.mapFolded);
    else if ((e.code === 'ArrowLeft' || e.code === 'ArrowRight') && V.cmp) {
      e.preventDefault();
      const d = Math.round((e.shiftKey ? 100 : 10) / V.cmp.step) * (e.code === 'ArrowLeft' ? -1 : 1);
      setCursor(Math.max(0, Math.min(V.cmp.n - 1, Math.max(0, state.cursor) + d)));
    } else if (e.code === 'Escape') {
      if (V.map && V.map.cancel()) return;
      if (V.focus) clearFocus();
      else if (V.lanesOpen) setLanesOpen(false);
      else if (state.drawer) setDrawer(false);
      else close();
    }
  }

  let flashT = 0;
  function flash(msg) {
    if (!V) return;
    let el = V.stage.querySelector('.rv-flash');
    if (!el) V.stage.append((el = h('div', { class: 'rv-flash' })));
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(flashT);
    flashT = setTimeout(() => el.classList.add('hidden'), 2400);
  }

  IST.Review.open = open;
  IST.Review.close = close;
  IST.Review.state = state; // for dev tools
  IST.Review.view = () => V; // the live view, for dev tools
})();
