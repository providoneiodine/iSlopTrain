/*
 * The grip circle on the info card: one small g-g plot per car, at the cursor.
 *
 *   IST.Review.Grip.has(cmp)                       any lap with lateral and longitudinal g
 *   IST.Review.Grip.at(cmp, k, j) -> { x, y, used, limit }  lap k at grid index j, in g (x + right, y + throttle)
 *   IST.Review.Grip.draw(g, cmp, ks, j, from, box) one circle per lap in ks, laid out in box { w, h }
 *
 * Every lap is read at the same grid index (the same spot on the track), like the card's gaps.
 * The dashed ring is that lap's limit at its speed there (derive.js grip used); the head trails
 * a second of its path, and the stretch so far (from `from`) stays faintly behind it.
 */
(function () {
  'use strict';
  const Th = IST.Theme, G0 = 9.80665, FONT = IST.Symbols.FONT;
  const TRAIL = 1; // s of comet behind the head
  const SM = 4, SM_LIM = 25; // smoothing half-windows (samples) for g and for the limit

  function smooth(a, w) {
    const n = a.length, o = new Float64Array(n);
    let s = 0, k = 0;
    for (let i = 0; i < Math.min(n, w); i++) if (isFinite(a[i])) (s += a[i]), k++;
    for (let i = 0; i < n; i++) {
      const add = i + w, drop = i - w - 1;
      if (add < n && isFinite(a[add])) (s += a[add]), k++;
      if (drop >= 0 && isFinite(a[drop])) (s -= a[drop]), k--;
      o[i] = k ? s / k : NaN;
    }
    return o;
  }

  const cache = new WeakMap(); // lap -> { x, y, lim }
  /** The lap's g on the plot's axes and its limit, smoothed once per lap. */
  function prep(L) {
    let c = cache.get(L);
    if (c) return c;
    const n = L.latG.length;
    const x = smooth(Float64Array.from(L.latG, (v) => -v / G0), SM), y = smooth(Float64Array.from(L.longG, (v) => v / G0), SM);
    let lim = null;
    if (L.gripUse) {
      const e = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const u = L.gripUse[i];
        e[i] = isFinite(u) && u > 0.3 && u < 1.05 ? Math.hypot(x[i], y[i]) / u : NaN;
      }
      lim = smooth(e, SM_LIM);
    }
    c = { x, y, lim };
    cache.set(L, c);
    return c;
  }

  const has = (cmp) => !!cmp && cmp.laps.some((L) => L.latG && L.longG);

  function at(cmp, k, j) {
    const L = cmp.laps[k];
    if (!L || !L.latG || !L.longG) return null;
    j = Math.max(0, Math.min(cmp.n - 1, Math.round(j)));
    const c = prep(L), u = L.gripUse ? L.gripUse[j] : NaN;
    return { x: c.x[j], y: c.y[j], used: isFinite(u) ? Math.min(1, u) : NaN, limit: c.lim && isFinite(c.lim[j]) ? c.lim[j] : NaN };
  }

  const scales = new WeakMap();
  /** g at the rim: a half-g step above what the laps reach, so every car shares one scale. */
  function scaleOf(cmp) {
    if (scales.has(cmp)) return scales.get(cmp);
    let top = 1.5;
    cmp.laps.forEach((L) => {
      if (!L.latG || !L.longG) return;
      const c = prep(L), r = [];
      for (let i = 0; i < c.x.length; i += 3) if (isFinite(c.x[i])) r.push(Math.hypot(c.x[i], c.y[i]));
      r.sort((a, b) => a - b);
      top = Math.max(top, r[Math.floor(r.length * 0.98)] || 0);
    });
    const s = Math.ceil(top * 2 + 0.2) / 2;
    scales.set(cmp, s);
    return s;
  }

  function circle(g, cmp, k, j, from, cx, cy, R, gmax) {
    const L = cmp.laps[k], c = prep(L), s = R / gmax, P = (i) => [cx + c.x[i] * s, cy - c.y[i] * s];
    g.lineWidth = 1;
    g.strokeStyle = Th.line;
    g.beginPath();
    for (let q = 1; q <= Math.floor(gmax); q++) g.arc(cx, cy, q * s, 0, Math.PI * 2), g.moveTo(cx + (q + 1) * s, cy);
    g.moveTo(cx - R, cy);
    g.lineTo(cx + R, cy);
    g.moveTo(cx, cy - R);
    g.lineTo(cx, cy + R);
    g.stroke();
    if (j < 0) return;
    const p = at(cmp, k, j);
    if (isFinite(p.limit)) {
      g.setLineDash([3, 3]);
      g.strokeStyle = Th.text2;
      g.globalAlpha = 0.7;
      g.beginPath();
      g.arc(cx, cy, Math.min(R, p.limit * s), 0, Math.PI * 2);
      g.stroke();
      g.setLineDash([]);
    }
    const t = L.t, head = Math.round(j);
    let a = head;
    while (a > 0 && t[head] - t[a - 1] < TRAIL) a--;
    // the stretch so far, faint
    if (from >= 0 && from < a) {
      g.globalAlpha = 0.28;
      g.strokeStyle = L.color;
      g.beginPath();
      for (let i = from; i <= a; i++) i === from ? g.moveTo(...P(i)) : g.lineTo(...P(i));
      g.stroke();
    }
    // the last second, thickening toward the head
    g.lineCap = 'round';
    for (let i = a; i < head; i++) {
      const f = (i - a + 1) / Math.max(1, head - a);
      g.globalAlpha = 0.15 + 0.8 * f;
      g.lineWidth = 1 + 2 * f;
      g.beginPath();
      g.moveTo(...P(i));
      g.lineTo(...P(i + 1));
      g.stroke();
    }
    g.globalAlpha = 1;
    const [hx, hy] = P(head);
    g.fillStyle = Th.deep;
    g.beginPath();
    g.arc(hx, hy, 5.5, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = L.color;
    g.beginPath();
    g.arc(hx, hy, 4, 0, Math.PI * 2);
    g.fill();
  }

  function draw(g, cmp, ks, j, from, box) {
    g.clearRect(0, 0, box.w, box.h);
    const cols = Math.min(ks.length, 3), cw = box.w / cols, LAB = 18;
    const ch = (box.h - 0) / Math.ceil(ks.length / cols), R = Math.min(cw / 2 - 6, (ch - LAB) / 2 - 4);
    const gmax = scaleOf(cmp);
    ks.forEach((k, n) => {
      const L = cmp.laps[k];
      if (!L || !L.latG || !L.longG) return;
      const x0 = (n % cols) * cw, y0 = Math.floor(n / cols) * ch, cx = x0 + cw / 2, cy = y0 + R + 4;
      g.save();
      circle(g, cmp, k, j, from, cx, cy, R, gmax);
      g.restore();
      const p = j >= 0 ? at(cmp, k, j) : null, ly = cy + R + 14;
      g.fillStyle = L.color;
      g.fillRect(cx - R, ly - 9, 9, 9);
      g.font = '620 12px ' + FONT;
      g.fillStyle = Th.text;
      g.textAlign = 'left';
      g.fillText('L' + L.lap.lapNo, cx - R + 13, ly);
      g.font = '520 12px ' + FONT;
      g.fillStyle = Th.text2;
      g.textAlign = 'right';
      g.fillText(p && isFinite(p.used) ? Math.round(p.used * 100) + ' %' : '–', cx + R, ly);
    });
    g.textAlign = 'left';
  }

  IST.Review.Grip = { has, at, draw, scaleOf };
})();
