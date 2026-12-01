/*
 * Garage 61 import (js/review/garage61.js): the bookmarklet bridge goes easy on
 * Garage 61's API, the viewer only takes laps from the Garage 61 tab it opened,
 * and a lap that comes through lands on the same track as an .ibt from there,
 * with its telemetry.
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./harness');

const IST = load();
const G = IST.Review.Garage61;
const C = G.core;

const headers = (o) => (k) => (o[k] == null ? null : String(o[k]));

test('the bridge never calls faster than its minimum gap, and waits out Retry-After', () => {
  assert.ok(C.MIN_GAP >= 1000);
  assert.ok(C.waitAfter(200, headers({})) >= C.MIN_GAP);
  assert.ok(C.waitAfter(200, headers({ 'Retry-After': 0.2, 'X-Ratelimit-Bucket-Remaining': 0 })) >= C.MIN_GAP);
  // a hit limit: at least the time Garage 61 asks for
  assert.ok(C.waitAfter(429, headers({ 'Retry-After': 30 })) >= 30000);
  // a bucket emptied by a successful call: pause before the next one
  assert.ok(C.waitAfter(200, headers({ 'Retry-After': 4, 'X-Ratelimit-Global-Remaining': 0 })) >= 4000);
  // a 429 with no header still backs off well beyond the gap
  assert.ok(C.waitAfter(429, headers({})) > 10 * C.MIN_GAP);
  assert.ok(C.MAX_SEND <= 5);
});

test('the viewer only accepts laps from the Garage 61 tab it opened, with its nonce', () => {
  const tab = {}, other = {};
  const lap = (o) => Object.assign({ origin: 'https://garage61.net', source: tab, data: { type: 'ist-g61-lap', v: G.PROTO, nonce: 'abc', name: 'G61 lap.csv', csv: 'Speed,LapDistPct\n1,0\n' } }, o);
  const make = () => G.receiver({ source: () => tab, nonce: 'abc' });

  assert.equal(make()(lap()).type, 'lap');
  assert.equal(make()(lap({ origin: 'https://evil.example' })), null);
  assert.equal(make()(lap({ origin: 'null' })), null);
  assert.equal(make()(lap({ source: other })), null);
  assert.equal(make()(lap({ data: Object.assign({}, lap().data, { nonce: 'abd' }) })), null);
  assert.equal(make()(lap({ data: Object.assign({}, lap().data, { v: G.PROTO + 1 }) })), null);
  assert.equal(make()(lap({ data: Object.assign({}, lap().data, { csv: 42 }) })), null);
  assert.equal(make()(lap({ data: Object.assign({}, lap().data, { csv: { length: G.MAX_CSV + 1 } }) })), null);
  // a name can't smuggle a path or another extension
  const n = make()(lap({ data: Object.assign({}, lap().data, { name: '../../etc/x.html' }) })).name;
  assert.match(n, /^[A-Za-z0-9 ._-]+\.csv$/);
  assert.ok(!n.includes('/'));
  // no more than one send's worth of laps per connection
  const r = make();
  let got = 0;
  for (let i = 0; i < G.MAX_SEND + 3; i++) if (r(lap())) got++;
  assert.equal(got, G.MAX_SEND);
});

test('the bridge finds the layout loaded in the viewer', () => {
  const tracks = [
    { id: 1, name: 'Circuit de Spa-Francorchamps', variant: 'Endurance' },
    { id: 2, name: 'Circuit de Spa-Francorchamps', variant: 'Grand Prix Pits' },
    { id: 3, name: 'Lime Rock Park', variant: 'Grand Prix' },
  ];
  // an .ibt names it "TrackDisplayName · TrackConfigName"
  const m = C.matchTrack('Circuit de Spa-Francorchamps · Grand Prix Pits', tracks);
  assert.equal(m.best.id, 2);
  assert.ok(m.sure);
  // without a layout it asks rather than guessing between two
  const q = C.matchTrack('Circuit de Spa-Francorchamps', tracks);
  assert.equal(q.options.length, 2);
  assert.equal(q.sure, false);
  assert.equal(C.matchTrack('', tracks).best, null);
});

test('"Find similar laps" lists only faster laps within the slider, fastest first, unclean last', () => {
  const ref = { lapTime: 140, trackTemp: 30 };
  const laps = [
    { id: 'slower', lapTime: 140.3, trackTemp: 30 },
    { id: 'tooFast', lapTime: 137.9, trackTemp: 30 },
    { id: 'hot', lapTime: 139.8, trackTemp: 45 },
    { id: 'close', lapTime: 139.5, trackTemp: 31 },
    { id: 'unclean', lapTime: 139.9, trackTemp: 30, clean: false },
    { id: 'hidden', lapTime: 139.9, canViewTelemetry: false },
    { id: 'noTemp', lapTime: 139.0 },
  ];
  assert.deepEqual(C.faster(laps, ref, 2).map((l) => l.id), ['noTemp', 'close', 'hot', 'unclean']);
  assert.deepEqual(C.faster(laps, ref, 0.6).map((l) => l.id), ['close', 'hot', 'unclean']);
  assert.equal(C.faster(laps, {}, 2).length, 0);
  assert.equal(C.quickerMax(140), 7);
  assert.equal(C.quickerMax(60), 3);
});

test('a lap from the site\'s own search reads like an API lap, so the same columns and CSV rows work', () => {
  const x = { id: 'L1', lap_time: 135.31, start_time: '2026-11-22T17:30:58Z', clean: true, track_temp: 18.3, weather_air_temp: 18.3,
    weather_relative_humidity: 0.07, weather_precipitation: 0, weather_cloud_cover: 4, driver_rating: 4713, fuel_level: 9.1,
    driver: { slug: 'robin-example-3', firstname: 'Robin', lastname: 'Example' }, sectors: [{ sector_time: 37.86, incomplete: false }, { sector_time: 1, incomplete: true }],
    can_view_telemetry: true, have_samples: true };
  const l = C.faster([C.fromInternal(x, { name: 'Spa' }, { name: 'Cup' })], { lapTime: 136 }, 1)[0];
  assert.equal(l.internal, true);
  assert.equal(C.driverName(l.driver), 'Robin Example');
  assert.equal(l.rating, 4713);
  assert.equal(l.sectors[1], null);
  assert.match(C.withMeta('Speed\n1\n', l), /"Track temp","18\.3"/);
  assert.equal(C.fromInternal(Object.assign({}, x, { have_samples: false })).canViewTelemetry, false);
  // Garage 61 omits the flag, rather than setting it false, on laps it won't share
  assert.equal(C.fromInternal(Object.assign({}, x, { can_view_telemetry: undefined })).canViewTelemetry, false);
});

test('a lap brought over from Garage 61 lands on the same track as an .ibt from there, with its telemetry', () => {
  const T = IST.Telemetry.lib();
  const apiLap = {
    id: 'x', lapTime: 50.27, startTime: '2026-11-20T18:00:00Z',
    track: { id: 2, name: 'Circuit de Spa-Francorchamps', variant: 'Grand Prix Pits' },
    car: { id: 9, name: 'Cadillac V-Series.R GTP' },
    driver: { firstName: 'Sam', lastName: 'Driver' },
    trackTemp: 38.5, airTemp: 24, trackUsage: 60, trackWetness: 0, windVel: 2.5, relativeHumidity: 48, clouds: 2,
  };
  // a Garage 61 export: one lap, 60 Hz rows, flags as true / false, no time column
  const R = 200, L = 2 * Math.PI * R, v = 25, rows = Math.round((L / v) * 60);
  const lines = ['Speed,LapDistPct,Lat,Lon,Brake,Throttle,RPM,SteeringWheelAngle,Gear,Clutch,ABSActive,DRSActive,P2PActive,LatAccel,LongAccel,VertAccel,Yaw,YawRate,PositionType'];
  for (let i = 0; i < rows; i++) {
    const p = i / rows, a = p * 2 * Math.PI;
    const lat = 50.437 + (R * Math.sin(a)) / 111195, lon = 5.971 + (R * (1 - Math.cos(a))) / (111195 * Math.cos((50.437 * Math.PI) / 180));
    lines.push([v, p.toFixed(6), lat.toFixed(8), lon.toFixed(8), 0, 0.8, 7000, 0.1, 4, 0, 'false', 'false', 'false', (v * v) / R, 0, 9.8, a, v / R, 3].join(','));
  }
  const text = C.withMeta(lines.join('\n'), apiLap);
  const buf = new TextEncoder().encode(text).buffer;
  const s = T.process(C.fileName(apiLap), buf, {});
  assert.equal(s.meta.track, 'Circuit de Spa-Francorchamps · Grand Prix Pits');
  assert.equal(s.meta.car, 'Cadillac V-Series.R GTP');
  assert.equal(s.meta.driver, 'Sam Driver');
  assert.equal(s.laps.length, 1);
  // and the conditions Garage 61 recorded for it
  const c = s.laps[0].cond;
  assert.equal(c.trackTemp, 38.5);
  assert.equal(c.airTemp, 24);
  assert.ok(Math.abs(c.rubber - 0.6) < 1e-9);
  assert.equal(c.wetness, 0);
  assert.ok(Math.abs(c.humidity - 0.48) < 1e-9);
  assert.equal(c.skies, 'Partly cloudy');
  assert.ok(s.laps[0].speed && Math.abs(s.laps[0].speed[10] - v) < 0.5);
  assert.ok(Math.abs(s.laps[0].time - L / v) / (L / v) < 0.02);
  assert.match(C.fileName(apiLap), /^G61 0m50\.270 Sam Driver Cadillac V-Series\.R GTP\.csv$/);
});

test('a Garage 61 lap cut on the samples either side of the line has the same lap time as the .ibt lap it came from', () => {
  const T = IST.Telemetry.lib();
  // the first row is most of a sample past the line and the last just short of it, as Garage 61 cuts them
  const R = 200, L = 2 * Math.PI * R, v = 30, dp = v / 60 / L, p0 = dp * 0.9, rows = Math.floor((1 - p0) / dp) + 1;
  const lines = ['Speed,LapDistPct,Lat,Lon,Brake,Throttle,RPM,SteeringWheelAngle,Gear'];
  for (let i = 0; i < rows; i++) {
    const p = p0 + i * dp, a = p * 2 * Math.PI;
    const lat = 50.437 + (R * Math.sin(a)) / 111195, lon = 5.971 + (R * (1 - Math.cos(a))) / (111195 * Math.cos((50.437 * Math.PI) / 180));
    lines.push([v, p.toFixed(8), lat.toFixed(9), lon.toFixed(9), 0, 1, 7000, 0.1, 4].join(','));
  }
  const s = T.process('Garage 61 - Sam Driver - Car - Track - 00.41.887 - X.csv', new TextEncoder().encode(lines.join('\n')).buffer, {});
  assert.equal(s.laps.length, 1);
  assert.equal(s.laps[0].kind, 'full');
  assert.ok(Math.abs(s.laps[0].time - L / v) < 0.002, 'lap time ' + s.laps[0].time + ' vs ' + L / v);
  assert.ok(Math.abs(s.laps[0].len - L) < 0.5);
});

test('a Garage 61 lap of an updated layout lands on the same track as the .ibt from there', () => {
  const T = IST.Telemetry.lib();
  const rows = Array.from({ length: 50 }, (_, i) => [50, (0.1 + i / 100).toFixed(3), (36.586 + i * 1e-4).toFixed(6), -121.756].join(','));
  const csv = 'Speed,LapDistPct,Lat,Lon\n' + rows.join('\n');
  const g61 = T.process('Garage 61 - Sam Driver - Car - WeatherTech Raceway at Laguna Seca (2026) - 01.19.400 - X.csv', new TextEncoder().encode(csv).buffer, {});
  const len = 3556;
  // an .ibt keeps the year only in iRacing's own name for the layout
  const ibt = (id) => ({ format: 'iRacing .ibt', meta: { track: 'WeatherTech Raceway Laguna Seca', trackId: id }, trackLen: len });
  const lap = { meta: g61.meta, trackLen: len };
  assert.ok(T.sameTrack(ibt('lagunaseca 2026'), lap));
  assert.ok(!T.sameTrack(ibt('lagunaseca 2024'), lap), 'another version of the layout is another track');
  assert.ok(!T.sameTrack(ibt('lagunaseca'), lap), 'an .ibt with no year is the older layout');
  assert.ok(!T.sameTrack(ibt('lagunaseca'), ibt('lagunaseca 2026')));
  // a lap that doesn't say which version could be either
  assert.ok(T.sameTrack(ibt('lagunaseca'), { meta: { track: 'WeatherTech Raceway Laguna Seca' }, trackLen: len }));

  // the bookmark picks the updated version over the old one of the same name
  const tracks = [{ id: 1, name: 'WeatherTech Raceway at Laguna Seca' }, { id: 2, name: 'WeatherTech Raceway at Laguna Seca (2026)' }];
  const m = C.matchTrack('WeatherTech Raceway Laguna Seca', tracks, '2026');
  assert.equal(m.best.id, 2);
  assert.ok(m.sure);
});

test('a Garage 61 lap of Spa Grand Prix Pits lands on the same track as the .ibt of the Grand Prix layout, and not on Endurance', () => {
  const T = IST.Telemetry.lib();
  const spa = { lat: 50.4372, lon: 5.9714 };
  // as the real files name it: the .ibt says "Grand Prix" with iRacing's number, Garage 61 says "Grand Prix Pits"
  const ibt = (config, id, num) => ({ format: 'iRacing .ibt', meta: { track: 'Circuit de Spa-Francorchamps · ' + config, config, trackId: id, trackNum: num }, trackLen: 6929.3, origin: spa });
  const g61 = (track, len) => ({ format: 'CSV', meta: { track }, trackLen: len, origin: { lat: 50.4441, lon: 5.9653 } });
  const gp = ibt('Grand Prix', 'spa 2024 up', 523), endurance = ibt('Endurance', 'spa 2024 combined', 525);
  const lap = g61('Circuit de Spa-Francorchamps (Grand Prix Pits)', 6931.3);
  assert.ok(T.sameTrack(gp, lap));
  assert.ok(!T.sameTrack(endurance, lap), 'a differently named layout of the same length stays apart');
  assert.ok(!T.sameTrack(gp, endurance), "iRacing's track numbers tell the layouts apart");
  assert.ok(T.sameTrack(gp, ibt('Grand Prix', 'spa 2024 up', 523)));
  assert.ok(!T.sameTrack(gp, g61('Circuit de Spa-Francorchamps (Grand Prix Pits)', 7200)), 'a lap much longer than the layout is another layout');

  // names that don't match at all still land together when the place and lap length agree, but not across circuits
  assert.ok(T.sameTrack(gp, g61('Spa', 6925)));
  assert.ok(!T.sameTrack(gp, Object.assign(g61('Spa', 6925), { origin: { lat: 50.33, lon: 6.94 } })));

  // the bookmark picks Garage 61's Grand Prix Pits for the .ibt's Grand Prix without asking
  const tracks = [{ id: 1, name: 'Circuit de Spa-Francorchamps', variant: 'Endurance' }, { id: 2, name: 'Circuit de Spa-Francorchamps', variant: 'Grand Prix Pits' }, { id: 3, name: 'Circuit de Spa-Francorchamps', variant: 'Classic Pits' }];
  const m = C.matchTrack('Circuit de Spa-Francorchamps · Grand Prix', tracks, '2024');
  assert.equal(m.best.id, 2);
  assert.ok(m.sure);
});
