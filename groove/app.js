"use strict";
(() => {
  // src/analysis/client.ts
  var AnalysisError = class extends Error {
    constructor(message, why) {
      super(message);
      this.why = why;
    }
  };
  var STALL_MS = 15e4;
  function roomForHelper(seconds) {
    const nav = navigator;
    return (nav.hardwareConcurrency ?? 1) >= 4 && (nav.deviceMemory ?? 0) >= 8 && seconds >= 90 && seconds <= 7 * 60;
  }
  var nextJob = 1;
  function analyze(samples, sampleRate, handlers = {}, options = {}) {
    const jobId = nextJob++;
    const stallMs = options.stallMs ?? STALL_MS;
    let worker = null;
    let helper = null;
    let timer2 = 0;
    let early = null;
    let over = false;
    let cancel = () => {
    };
    const end = () => {
      over = true;
      clearInterval(timer2);
      worker?.terminate();
      helper?.terminate();
      worker = helper = null;
    };
    const done = new Promise((resolve, reject) => {
      const settle = (out) => {
        if (over) return;
        end();
        resolve(out);
      };
      const fail = (message, why) => {
        if (over) return;
        console.warn(message);
        const old = early && !/^\d+\.\d+\.\d+/.test(early.version);
        if (early) settle({ analysis: early, fallback: { kind: old ? "old" : "rough", why } });
        else {
          end();
          reject(new AnalysisError(message, why));
        }
      };
      cancel = () => {
        if (over) return;
        end();
        reject(new AnalysisError("cancelled", "cancelled"));
      };
      try {
        worker = new Worker("analysis.worker.js");
      } catch (err) {
        fail(String(err), "unsupported");
        return;
      }
      let quiet = 0;
      let last = performance.now();
      timer2 = window.setInterval(() => {
        const now = performance.now();
        if (!document.hidden) quiet += Math.min(1500, now - last);
        last = now;
        if (quiet >= stallMs) fail("analysis timed out", "slow");
      }, Math.min(1e3, stallMs / 4));
      worker.onmessage = (e) => {
        const m = e.data;
        if (m.jobId !== jobId) return;
        quiet = 0;
        if (m.type === "progress") handlers.progress?.(m.stage, m.fraction);
        else if (m.type === "quick") {
          early = m.analysis;
          handlers.quick?.(m.analysis);
        } else if (m.type === "final") settle({ analysis: m.analysis, ...m.fallback ? { fallback: m.fallback } : {} });
        else fail(m.message, "failed");
      };
      worker.onerror = (e) => fail(`analysis worker failed: ${e.message}`, "failed");
      const req = { type: "analyze", jobId, samples, sampleRate, ...options.legacy ? { legacy: true } : {} };
      const transfer = [samples.buffer];
      if (!options.legacy && options.helper) {
        try {
          const channel = new MessageChannel();
          helper = new Worker("model.worker.js");
          helper.onerror = (e) => {
            e.preventDefault();
            worker?.postMessage({ type: "helperGone" });
            helper?.terminate();
            helper = null;
          };
          helper.postMessage({ port: channel.port2 }, [channel.port2]);
          req.helper = channel.port1;
          transfer.push(channel.port1);
        } catch (err) {
          console.warn(err);
        }
      }
      worker.postMessage(req, transfer);
    });
    return { done, cancel: () => cancel() };
  }
  function fetchEngine() {
    try {
      const worker = new Worker("analysis.worker.js");
      worker.onmessage = worker.onerror = () => worker.terminate();
      worker.postMessage({ type: "fetch" });
    } catch {
    }
  }

  // src/analysis/dsp.ts
  var PEAKS_PPS = 200;
  function twoTonePeaks(x, sr, pps = PEAKS_PPS) {
    const n = Math.ceil(x.length / sr * pps);
    const lo = new Float32Array(n);
    const hi = new Float32Array(n);
    const a = 1 - Math.exp(-2 * Math.PI * 160 / sr);
    let lp1 = 0;
    let lp2 = 0;
    let i = 0;
    for (let b = 0; b < n; b++) {
      const end = Math.min(x.length, Math.floor((b + 1) * sr / pps));
      let l = 0;
      let h2 = 0;
      for (; i < end; i++) {
        const v = x[i];
        lp1 += a * (v - lp1);
        lp2 += a * (lp1 - lp2);
        const al = Math.abs(lp2);
        const ah = Math.abs(v - lp2);
        if (al > l) l = al;
        if (ah > h2) h2 = ah;
      }
      lo[b] = l;
      hi[b] = h2;
    }
    const loud = (a2) => Float32Array.from(a2).sort()[Math.floor(a2.length * 0.99)] ?? 0;
    const max = Math.max(1e-6, loud(lo), loud(hi));
    const low = new Uint8Array(n);
    const high = new Uint8Array(n);
    for (let b = 0; b < n; b++) {
      low[b] = Math.round(255 * Math.min(1, Math.pow(lo[b] / max, 0.8)));
      high[b] = Math.round(255 * Math.min(1, Math.pow(hi[b] / max, 0.8)));
    }
    return { pps, low, high };
  }

  // src/analysis/legacy.ts
  var LEGACY_VERSION = "legacy-1";
  function emptyAnalysis(duration, x, sr) {
    return {
      version: "none",
      duration,
      beats: [],
      beatConf: [],
      bars: [],
      bpm: 0,
      sections: [],
      onsets: [],
      peaks: x && sr ? twoTonePeaks(x, sr) : { pps: 1, low: new Uint8Array(0), high: new Uint8Array(0) }
    };
  }

  // src/analysis/protocol.ts
  var RUST_VERSION = "2.0.0";
  var ENGINE_VERSION = RUST_VERSION;
  var ROUGH = "-quick";

  // src/audio/align.ts
  var HOP = 0.01;
  function attackEnvelope(x, sampleRate) {
    const hop = Math.round(sampleRate * HOP);
    const n = Math.floor(x.length / hop);
    const out = new Float32Array(n);
    let last = 0;
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let k = i * hop; k < (i + 1) * hop; k++) sum += x[k] * x[k];
      const level = Math.log(1 + 100 * Math.sqrt(sum / hop));
      out[i] = Math.max(0, level - last);
      last = level;
    }
    return out;
  }
  function findOffset(original, other, sampleRate, otherRate = sampleRate, maxSeconds = 8) {
    const a = attackEnvelope(original, sampleRate);
    const b = attackEnvelope(other, otherRate);
    const mean = (v) => v.reduce((s, x) => s + x, 0) / Math.max(1, v.length);
    const ma = mean(a);
    const mb = mean(b);
    let energyA = 0;
    let energyB = 0;
    for (const v of a) energyA += (v - ma) ** 2;
    for (const v of b) energyB += (v - mb) ** 2;
    const norm = Math.sqrt(energyA * energyB) || 1;
    const reach = Math.round(maxSeconds / HOP);
    const scores = new Float32Array(2 * reach + 1);
    for (let lag = -reach; lag <= reach; lag++) {
      let sum = 0;
      const from = Math.max(0, -lag);
      const to = Math.min(a.length, b.length - lag);
      for (let i = from; i < to; i++) sum += (a[i] - ma) * (b[i + lag] - mb);
      scores[lag + reach] = sum / norm;
    }
    let best = reach;
    for (let i = 0; i < scores.length; i++) if (scores[i] > scores[best]) best = i;
    if (scores[reach] >= 0.95 * scores[best]) best = reach;
    const spread = Math.sqrt(scores.reduce((s, x) => s + x * x, 0) / scores.length);
    const sure = scores[best] > 0.08 && scores[best] > 3 * spread;
    let fine = 0;
    if (best > 0 && best < scores.length - 1) {
      const l = scores[best - 1];
      const m = scores[best];
      const r = scores[best + 1];
      const d = l - 2 * m + r;
      if (d < 0) fine = 0.5 * (l - r) / d;
    }
    return { offset: sure ? (best - reach + fine) * HOP : 0, sure };
  }
  function shifted(data, offsetSamples, length) {
    const out = new Float32Array(length);
    const from = Math.max(0, -offsetSamples);
    const to = Math.min(length, data.length - offsetSamples);
    if (to > from) out.set(data.subarray(from + offsetSamples, to + offsetSamples), from);
    return out;
  }

  // src/app/songid.ts
  async function songId(file) {
    const part = 1 << 20;
    const [head, tail] = await Promise.all([
      file.slice(0, part).arrayBuffer(),
      file.slice(Math.max(0, file.size - part)).arrayBuffer()
    ]);
    const sample = new Uint8Array(head.byteLength + tail.byteLength + 8);
    sample.set(new Uint8Array(head));
    sample.set(new Uint8Array(tail), head.byteLength);
    new DataView(sample.buffer).setFloat64(head.byteLength + tail.byteLength, file.size);
    const hash = await crypto.subtle.digest("SHA-256", sample);
    return Array.from(new Uint8Array(hash).slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  // src/beatmap/follow.ts
  var STEP = 6e-3;
  var SUPPORT = 0.02;
  var STIFFNESS = 14;
  var weight = (o) => o.strength * (1 + 0.8 * o.low);
  var AGREE = 0.03;
  var known = /* @__PURE__ */ new WeakMap();
  function risesOf({ onsets, peaks }) {
    const level = (from, to, whole = false) => {
      let max = 0;
      const last = whole && peaks.pps < 200 ? Math.floor(to * peaks.pps) : Math.ceil(to * peaks.pps);
      const end = Math.min(peaks.low.length, last);
      for (let i = Math.max(0, Math.floor(from * peaks.pps)); i < end; i++) max = Math.max(max, peaks.low[i], peaks.high[i]);
      return max / 255;
    };
    return onsets.map((o) => Math.max(0, level(o.t - 4e-3, o.t + 0.04) - level(o.t - 0.06, o.t - 8e-3, true)));
  }
  function clearHits(a) {
    const { onsets, peaks } = a;
    if (!peaks.low.length || !onsets.length) return onsets;
    let out = known.get(onsets);
    if (out) return out;
    const rises = risesOf(a);
    const loud = [...rises].sort((x, y) => x - y)[Math.floor(rises.length * 0.9)];
    const least = Math.max(0.04, 0.22 * loud);
    out = onsets.flatMap((o, i) => rises[i] >= least ? [{ ...o, strength: o.strength * Math.min(1, rises[i] / (0.6 * loud)) }] : []);
    known.set(onsets, out);
    return out;
  }
  function lineAt(points, x) {
    const slopes = [];
    for (let i = 0; i < points.length; i++)
      for (let j = i + 1; j < points.length; j++) slopes.push((points[j][1] - points[i][1]) / (points[j][0] - points[i][0]));
    const mid = (v) => {
      v.sort((p, q) => p - q);
      return (v[v.length - 1 >> 1] + v[v.length >> 1]) / 2;
    };
    const slope = mid(slopes);
    return mid(points.map(([px, py]) => py - slope * px)) + slope * x;
  }
  function firstOnset(onsets, t2) {
    let lo = 0;
    let hi = onsets.length;
    while (lo < hi) {
      const mid = lo + hi >> 1;
      if (onsets[mid].t < t2) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  function followHits(from, to, guess, onsets) {
    const n = guess.length;
    if (n < 2 || !onsets.length) return guess;
    const expected = [from, ...guess, to];
    const period2 = (to - from) / (n + 1);
    if (period2 < 0.15 || period2 > 2) return guess;
    const reach = Math.min(1.5, Math.max(0.4 * period2, 0.035 * (to - from)));
    const size2 = Math.floor(2 * reach / STEP) + 1;
    const reward = (t2) => {
      let best = 0;
      for (let i = firstOnset(onsets, t2 - 0.03); i < onsets.length && onsets[i].t <= t2 + 0.03; i++) {
        const d = (onsets[i].t - t2) / 0.014;
        const v = weight(onsets[i]) * Math.exp(-0.5 * d * d);
        if (v > best) best = v;
      }
      return best;
    };
    let prevScore = new Float64Array(1);
    let prevBase = from;
    let prevCount = 1;
    const back = [];
    const bases = [];
    for (let k = 1; k <= n + 1; k++) {
      const last = k === n + 1;
      const P = expected[k] - expected[k - 1];
      const base = last ? to : expected[k] - reach;
      const count = last ? 1 : size2;
      const score = new Float64Array(count).fill(-Infinity);
      const from_ = new Int32Array(count);
      for (let j2 = 0; j2 < count; j2++) {
        const t2 = base + j2 * STEP;
        const lo = Math.max(0, Math.ceil((t2 - 1.22 * P - prevBase) / STEP));
        const hi = Math.min(prevCount - 1, Math.floor((t2 - 0.8 * P - prevBase) / STEP));
        let best = -Infinity;
        let arg = -1;
        for (let i = lo; i <= hi; i++) {
          const rel = (t2 - (prevBase + i * STEP) - P) / P;
          const v = prevScore[i] - STIFFNESS * rel * rel;
          if (v > best) {
            best = v;
            arg = i;
          }
        }
        if (arg < 0) continue;
        const stray = (t2 - expected[k]) / reach;
        score[j2] = best + (last ? 0 : reward(t2) - 0.04 * stray * stray);
        from_[j2] = arg;
      }
      back.push(from_);
      bases.push(base);
      prevScore = score;
      prevBase = base;
      prevCount = count;
    }
    if (!Number.isFinite(prevScore[0])) return guess;
    const path = new Array(n + 2);
    path[n + 1] = to;
    path[0] = from;
    let j = 0;
    for (let k = n + 1; k >= 2; k--) {
      j = back[k - 1][j];
      path[k - 1] = bases[k - 2] + j * STEP;
    }
    const found = new Array(n + 2);
    found[0] = from;
    found[n + 1] = to;
    for (let k = 1; k <= n; k++) {
      const t2 = path[k];
      let best;
      for (let i = firstOnset(onsets, t2 - SUPPORT); i < onsets.length && onsets[i].t <= t2 + SUPPORT; i++)
        if (!best || weight(onsets[i]) > weight(best)) best = onsets[i];
      if (best) found[k] = best.t;
    }
    const fixed = found.slice();
    let hits = 0;
    for (let k = 1; k <= n; k++) {
      const v = found[k];
      if (v === void 0) continue;
      const around = [];
      for (let j2 = k - 1; j2 >= 0 && j2 >= k - 12 && around.length < 4; j2--) if (found[j2] !== void 0) around.push([j2, found[j2]]);
      const before = around.length;
      for (let j2 = k + 1; j2 <= n + 1 && j2 <= k + 12 && around.length < before + 4; j2++) if (found[j2] !== void 0) around.push([j2, found[j2]]);
      if (around.length >= 2 && Math.abs(v - lineAt(around, k)) > AGREE) fixed[k] = void 0;
      else hits++;
    }
    if (hits < n * 0.35) return guess;
    const out = [];
    let a = 0;
    while (a <= n) {
      let b = a + 1;
      while (fixed[b] === void 0) b++;
      const even = [];
      for (let k = a + 1; k < b; k++) {
        const frac = (expected[k] - expected[a]) / (expected[b] - expected[a]);
        even.push(fixed[a] + frac * (fixed[b] - fixed[a]));
      }
      const near = (from2, step) => {
        let end = from2;
        for (let k = 1; k <= 10; k++) if (fixed[from2 + k * step] !== void 0) end = from2 + k * step;
        return Math.abs(end - from2) >= 6 ? { period: Math.abs(fixed[end] - fixed[from2]) / Math.abs(end - from2), beats: Math.abs(end - from2) } : void 0;
      };
      const next = near(b, 1);
      const last = next ? void 0 : near(a, -1);
      out.push(...bend(even, (fixed[b] - fixed[a]) / (b - a), next, last));
      if (b <= n) out.push(fixed[b]);
      a = b;
    }
    return out;
  }
  function bend(even, mean, next, last) {
    const near = next ?? last;
    const count = even.length + 1;
    if (!near || count < 8) return even;
    const limit = 0.08 * mean / count;
    const slope = Math.max(-limit, Math.min(limit, (near.period - mean) / (count / 2 + near.beats / 2))) * (next ? 1 : -1);
    return even.map((t2, i) => t2 + slope * (i + 1) * (i + 1 - count) / 2);
  }
  function tracker(fromT, period2, dir, onsets, shape = () => 1) {
    let t2 = fromT;
    let P = period2;
    let i = 0;
    let lost = 0;
    return {
      get period() {
        return P;
      },
      next() {
        const ratio = shape(i++);
        const predicted = t2 + dir * P * ratio;
        const window2 = (lost > 2 ? 0.09 : 0.13) * P;
        let best = 0;
        let hit;
        for (let k = firstOnset(onsets, predicted - window2); k < onsets.length && onsets[k].t <= predicted + window2; k++) {
          const v = weight(onsets[k]) * (1 - Math.abs(onsets[k].t - predicted) / (window2 * 1.5));
          if (v > best) {
            best = v;
            hit = onsets[k].t;
          }
        }
        if (hit !== void 0 && best > 0.15) {
          const step = Math.abs(hit - t2) / ratio;
          P = Math.min(period2 * 1.15, Math.max(period2 * 0.85, 0.75 * P + 0.25 * step));
          t2 = hit;
          lost = 0;
        } else {
          t2 = predicted;
          lost++;
        }
        return t2;
      }
    };
  }
  function countBeats(fromT, toT, period2, onsets) {
    const dir = toT >= fromT ? 1 : -1;
    const walk2 = tracker(fromT, period2, dir, onsets);
    let t2 = fromT;
    let count = 0;
    while ((toT - t2) * dir > walk2.period * 0.5 && count < 2e4) {
      t2 = walk2.next();
      count++;
    }
    return count * dir;
  }
  function trackBeats(fromT, count, period2, dir, onsets, shape) {
    const walk2 = tracker(fromT, period2, dir, onsets, shape);
    return Array.from({ length: Math.max(0, count) }, () => walk2.next());
  }
  function snapToHit(t2, onsets, window2 = 0.07) {
    let best = 0;
    let out = t2;
    for (let i = firstOnset(onsets, t2 - window2); i < onsets.length && onsets[i].t <= t2 + window2; i++) {
      const v = weight(onsets[i]) * (1 - Math.abs(onsets[i].t - t2) / (window2 * 1.6));
      if (v > best) {
        best = v;
        out = onsets[i].t;
      }
    }
    return out;
  }
  function smoothPulse(times, pinned) {
    const off = (i) => times[i] - (times[i - 1] + times[i + 1]) / 2;
    for (let pass = 0; pass < 4; pass++) {
      let moved = false;
      for (let i = 1; i + 1 < times.length; i++) {
        const d = off(i);
        if (Math.abs(d) <= AGREE) continue;
        if (!pinned(i)) {
          times[i] = times[i] - d;
          moved = true;
          continue;
        }
        for (const side of [-1, 1])
          for (let k = 1; k <= 4; k++) {
            const j = i + side * k;
            if (j < 0 || j >= times.length || pinned(j)) break;
            times[j] = times[j] + d * (1 - k / 5);
            moved = true;
          }
      }
      if (!moved) return;
    }
  }
  function tempoDoubt(a) {
    if (/^\d+\./.test(a.version)) return null;
    const fast = a.bpm >= 125;
    const slow = a.bpm > 0 && a.bpm <= 80;
    if (!fast && !slow || !a.peaks.low.length || !a.onsets.length) return null;
    const rises = risesOf(a);
    const loud = [...rises].sort((x, y) => x - y)[Math.floor(rises.length * 0.9)];
    const strong = a.onsets.filter((_, i) => rises[i] >= Math.max(0.08, 0.45 * loud));
    const beat = 60 / a.bpm;
    const apart = (beats) => strong.slice(1).filter((o, i) => Math.abs(o.t - strong[i].t - beats * beat) < 0.12 * beats * beat).length;
    if (fast) {
      const wide = apart(2) + apart(4);
      return wide >= 12 && wide > 2 * apart(1) ? 0.5 : null;
    }
    const close = apart(0.5);
    return close >= 12 && close > 2 * (apart(1) + apart(2)) ? 2 : null;
  }

  // src/beatmap/local.ts
  var CORE = 4;
  var SMALL = 0.04;
  var ALIKE = 0.04;
  var APART = 0.25;
  var NEAR = 32;
  var DOUBT = 0.6;
  var period = (grid, n) => {
    const a = Math.max(grid.lo, Math.min(grid.hi - 8, n - 4));
    const b = Math.min(grid.hi, a + 8);
    return b > a ? (grid.at(b) - grid.at(a)) / (b - a) : 0.5;
  };
  function support(hits, t2, within) {
    let best = 0;
    for (let i = firstOnset(hits, t2 - within); i < hits.length && hits[i].t <= t2 + within; i++)
      best = Math.max(best, hits[i].strength * (1 + 0.8 * hits[i].low));
    return best;
  }
  function walk(grid, hits, beat, by, dir, confirmed2) {
    let reached = beat + dir * CORE;
    if (Math.abs(by) <= SMALL) return reached;
    const within = Math.min(0.03, 0.1 * period(grid, beat));
    let silent = 0;
    for (let from = CORE + 1; ; from += 4) {
      let moved = 0;
      let stayed = 0;
      let movedWeight = 0;
      let stayedWeight = 0;
      let conf = 0;
      let count = 0;
      for (let k = from; k < from + 4; k++) {
        const n = beat + dir * k;
        if (n < grid.lo || n > grid.hi) break;
        const there = support(hits, grid.at(n) + by, within);
        const here = support(hits, grid.at(n), within);
        if (there) moved++;
        if (here) stayed++;
        movedWeight += there;
        stayedWeight += here;
        conf += grid.conf(n);
        count++;
      }
      if (!count) return reached;
      const end = beat + dir * (from + count - 1);
      if (confirmed2 && (moved || !stayed)) reached = end;
      else if (moved >= 2 && movedWeight > 1.1 * stayedWeight) {
        reached = end;
        silent = 0;
      } else if (stayed >= 2 && stayedWeight > 1.25 * movedWeight) return reached;
      else if (conf / count < DOUBT) reached = end;
      else if (++silent >= 4) return reached;
    }
  }
  function fading(grid, hits, from, by, dir, most) {
    if (Math.abs(by) <= SMALL) return most;
    const within = Math.min(0.03, 0.1 * period(grid, from));
    for (let k = 1; k < most; k++) {
      const n = from + dir * k;
      if (n < grid.lo || n > grid.hi) break;
      if (support(hits, grid.at(n), within) && !support(hits, grid.at(n) + by, within)) return k;
    }
    return most;
  }
  function offsets(grid, hits, pins) {
    const by = pins.map((p) => p.t - grid.at(p.beat));
    const alike = (i) => Math.abs(by[i]) > SMALL && pins.some((q, j) => Math.abs(q.beat - pins[i].beat) >= Math.max(16, APART * (grid.hi - grid.lo)) && Math.abs(by[j] - by[i]) <= ALIKE);
    const reach = pins.map((p, i) => {
      const most = Math.max(4, Math.min(12, Math.ceil(Math.abs(by[i]) / (0.06 * period(grid, p.beat)))));
      const lo = walk(grid, hits, p.beat, by[i], -1, alike(i));
      const hi = walk(grid, hits, p.beat, by[i], 1, alike(i));
      return { beat: p.beat, by: by[i], lo, hi, down: fading(grid, hits, lo, by[i], -1, most), up: fading(grid, hits, hi, by[i], 1, most) };
    });
    const weight2 = (beyond, fade) => beyond <= 0 ? 1 : Math.max(0, 1 - beyond / fade);
    const after = (r, n) => r.by * weight2(n - r.hi, r.up);
    const before = (r, n) => r.by * weight2(r.lo - n, r.down);
    return (n) => {
      if (!reach.length) return 0;
      const first = reach[0];
      const last = reach[reach.length - 1];
      if (n <= first.beat) return before(first, n);
      if (n >= last.beat) return after(last, n);
      let i = 0;
      while (reach[i + 1].beat <= n) i++;
      const p = reach[i];
      const q = reach[i + 1];
      const joined = q.beat - p.beat <= NEAR || p.hi + p.up >= q.lo - q.down || Math.abs(q.by - p.by) <= ALIKE && Math.abs(p.by) > SMALL;
      if (!joined) return after(p, n) + before(q, n);
      const a = grid.at(p.beat);
      const b = grid.at(q.beat);
      const frac = b > a ? (grid.at(n) - a) / (b - a) : (n - p.beat) / (q.beat - p.beat);
      return p.by + frac * (q.by - p.by);
    };
  }
  function countRuns(a) {
    const { beats, beatConf } = a;
    const steps = beats.slice(1).map((t2, i) => t2 - beats[i]);
    const broken = beats.map((_, i) => {
      const low = beatConf[i] < 0.5 && (beatConf[i - 1] < 0.5 || beatConf[i + 1] < 0.5);
      if (low) return true;
      if (i < 1 || i >= steps.length) return false;
      const near = steps.slice(Math.max(0, i - 6), i + 6).sort((x, y) => x - y);
      const usual = near[near.length >> 1];
      return Math.abs(steps[i] - usual) > 0.2 * usual;
    });
    const out = [];
    let from = 0;
    for (let i = 1; i <= beats.length; i++)
      if (i === beats.length || broken[i - 1] && !broken[i]) {
        out.push([from, i]);
        from = i;
      }
    return out;
  }

  // src/beatmap/names.ts
  var VERSE_BARS = 8;
  var INTRO_BARS = 8;
  function soberNames(a) {
    const parts = a.sections;
    const bars = (p) => a.bars.filter((b) => b.beat >= p.startBeat && b.beat < p.endBeat).length;
    const chorus = parts.findIndex((p) => p.label === "Chorus");
    const verses = new Set(
      parts.filter((p, i) => p.label === "Verse" && i < chorus && parts.findIndex((q) => q.group === p.group) === i && bars(p) >= VERSE_BARS).map((p) => p.group)
    );
    return parts.map((p, i) => {
      const sure = p.label === "Chorus" || p.label === "Song" || p.label === "Part" || p.label === "Verse" && verses.has(p.group) || p.label === "Intro" && i === 0 && (bars(p) <= INTRO_BARS || parts.every((q, j) => j === 0 || q.group !== p.group)) || p.label === "Outro" && i === parts.length - 1;
      return sure ? p : { ...p, label: "Part", conf: 0.1 };
    });
  }

  // src/beatmap/map.ts
  var followsTempo = (a) => /^\d+\.\d+\.\d+$/.test(a.version);
  function doubtOf(a) {
    if (followsTempo(a)) return { below: 0.6, run: 2 };
    if (/^\d+\./.test(a.version)) return { below: 0, run: 1 };
    return { below: 0.12, run: 4 };
  }
  function mainMeter(a) {
    const count = /* @__PURE__ */ new Map();
    for (const b of a.bars) count.set(b.bpb, (count.get(b.bpb) ?? 0) + 1);
    let best = 4;
    let most = 0;
    for (const [bpb, n] of count)
      if (n > most) {
        best = bpb;
        most = n;
      }
    return best;
  }
  var emptyFixes = () => ({ anchors: [], factor: 1 });
  var isEmptyFixes = (f) => f.anchors.length === 0 && f.factor === 1 && f.bpb === void 0 && f.sections === void 0 && f.period === void 0 && !f.slide;
  var median = (a) => {
    const s = [...a].sort((x, y) => x - y);
    return s.length ? s[s.length >> 1] : 0;
  };
  var halfParity = (a) => (a.bars[0]?.beat ?? 0) % 2;
  function toFactor(i, factor, parity) {
    return factor === 2 ? i * 2 : factor === 0.5 ? Math.round((i - parity) / 2) : i;
  }
  function fromFactor(i, factor, parity) {
    return factor === 2 ? Math.round(i / 2) : factor === 0.5 ? i * 2 + parity : i;
  }
  function listGrid(times, conf) {
    const n = times.length;
    const headStep = n > 1 ? median(times.slice(1, 9).map((t2, i) => t2 - times[i])) : 0.5;
    const tailStep = n > 1 ? median(times.slice(-9).slice(1).map((t2, i) => t2 - times.slice(-9)[i])) : 0.5;
    return {
      lo: 0,
      hi: n - 1,
      at: (i) => i < 0 ? times[0] + i * headStep : i >= n ? times[n - 1] + (i - n + 1) * tailStep : times[i],
      conf: (i) => conf[Math.max(0, Math.min(n - 1, i))] ?? 0
    };
  }
  function detectedGrid(a, factor) {
    let times = a.beats;
    let conf = a.beatConf;
    if (factor === 2) {
      times = [];
      conf = [];
      a.beats.forEach((t2, i) => {
        times.push(t2);
        conf.push(a.beatConf[i]);
        const next = a.beats[i + 1];
        if (next !== void 0) {
          times.push((t2 + next) / 2);
          conf.push(Math.min(a.beatConf[i], a.beatConf[i + 1]));
        }
      });
    } else if (factor === 0.5) {
      const p = halfParity(a);
      times = a.beats.filter((_, i) => i % 2 === p);
      conf = a.beatConf.filter((_, i) => i % 2 === p);
    }
    return listGrid(times, conf);
  }
  function periodGrid(period2, anchor, a) {
    const t0 = anchor ? anchor.t - anchor.beat * period2 : a.beats[0] ?? 0;
    return {
      lo: Math.ceil((0 - t0) / period2 - 1e-6),
      hi: Math.floor((a.duration - t0) / period2),
      at: (i) => t0 + i * period2,
      conf: () => 1
    };
  }
  function cleanAnchors(anchors) {
    const sorted = [...anchors].sort((x, y) => x.beat - y.beat);
    const out = [];
    for (const p of sorted) {
      const last = out[out.length - 1];
      if (last && (p.beat <= last.beat || p.t <= last.t + 0.05)) continue;
      out.push(p);
    }
    return out;
  }
  function applyFixes(a, fixes) {
    const pins = cleanAnchors(fixes.anchors);
    const usable2 = fixes.period !== void 0 || a.beats.length > 1;
    const doubt = doubtOf(a);
    if (!usable2) {
      return { duration: a.duration, first: 0, beats: [], conf: [], bars: [], bpb: fixes.bpb ?? 4, sections: [], pins: [], found: false, doubt };
    }
    let grid = fixes.period !== void 0 ? periodGrid(fixes.period, pins[0], a) : detectedGrid(a, fixes.factor);
    const hits = clearHits(a);
    const trusted = followsTempo(a) && fixes.period === void 0;
    if (trusted && fixes.slide) {
      const { at } = grid;
      grid = { ...grid, at: (n) => at(n) + fixes.slide };
    }
    const shift = trusted && pins.length ? offsets(grid, hits, pins) : null;
    const between = /* @__PURE__ */ new Map();
    const rebuilt = /* @__PURE__ */ new Set();
    const segments = (shift ? [] : pins.slice(1)).map((q, k) => {
      const p = pins[k];
      const g0 = grid.at(p.beat);
      const g1 = grid.at(q.beat);
      const inner = [];
      for (let n = p.beat + 1; n < q.beat; n++) {
        const frac = g1 > g0 ? (grid.at(n) - g0) / (g1 - g0) : (n - p.beat) / (q.beat - p.beat);
        inner.push(p.t + frac * (q.t - p.t));
      }
      for (let n = p.beat + 1; n < q.beat; n++) rebuilt.add(n);
      const times2 = followHits(p.t, q.t, inner, hits);
      return { p, q, times: times2, quiet: times2 === inner };
    });
    for (const [k, seg2] of segments.entries()) {
      const times2 = seg2.quiet ? lean(seg2, segments[k - 1], segments[k + 1]) : seg2.times;
      times2.forEach((t2, i) => between.set(seg2.p.beat + 1 + i, t2));
    }
    const firstPin = pins[0];
    const lastPin = pins[pins.length - 1];
    const headShift = firstPin ? firstPin.t - grid.at(firstPin.beat) : 0;
    const tailShift = lastPin ? lastPin.t - grid.at(lastPin.beat) : 0;
    const pinAt = new Map(pins.map((p) => [p.beat, p.t]));
    const before = shift ? null : carryOn(a, grid, hits, pins, between, -1);
    const after = shift ? null : carryOn(a, grid, hits, pins, between, 1);
    const timeOf = (n) => {
      const known2 = pinAt.get(n) ?? between.get(n);
      if (known2 !== void 0) return known2;
      if (shift) return grid.at(n) + shift(n);
      if (lastPin && n > lastPin.beat) return after ? after(n) : grid.at(n) + tailShift;
      if (before && firstPin && n < firstPin.beat) return before(n);
      return grid.at(n) + headShift;
    };
    const room = (n) => {
      if (!trusted) return true;
      if (n < grid.lo) return !!before || timeOf(n) > grid.at(grid.lo) - (grid.at(grid.lo + 1) - grid.at(grid.lo)) / 2;
      if (n > grid.hi) return !!after || timeOf(n) < grid.at(grid.hi) + (grid.at(grid.hi) - grid.at(grid.hi - 1)) / 2;
      return true;
    };
    let first = grid.lo;
    while (timeOf(first - 1) >= -0.03 && room(first - 1)) first--;
    while (timeOf(first) < -0.03) first++;
    const times = [];
    for (let n = first; ; n++) {
      const t2 = timeOf(n);
      if (t2 > a.duration - 0.02 || !room(n)) break;
      times.push(t2);
      if (times.length > 2e4) break;
    }
    if (pins.length) {
      const smooth = [...times];
      smoothPulse(smooth, (i) => pinAt.has(first + i));
      const past = (n) => after && lastPin && n > lastPin.beat || before && firstPin && n < firstPin.beat;
      smooth.forEach((t2, i) => {
        if (!trusted || rebuilt.has(first + i) || past(first + i)) times[i] = t2;
      });
    }
    const beats = [];
    const conf = [];
    for (const [i, t2] of times.entries()) {
      const n = first + i;
      const prev = beats[beats.length - 1];
      beats.push(Math.max(0, prev === void 0 ? t2 : Math.max(t2, prev + 0.02)));
      const sure = pinAt.has(n) ? 1 : trusted ? 0.75 : 0.5;
      const held3 = between.has(n) || pinAt.has(n) || !!shift && pins.some((x) => Math.abs(x.beat - n) <= 4);
      conf.push(pins.length && held3 ? Math.max(grid.conf(n), sure) : grid.conf(n));
    }
    const end = first + beats.length;
    const bars = buildBars(a, fixes, pins, first, end);
    const bpb = fixes.bpb ?? mainMeter(a);
    const map = { duration: a.duration, first, beats, conf, bars, bpb, sections: [], pins, found: beats.length > 1, doubt };
    map.sections = buildSections(a, fixes, map);
    return map;
  }
  function lean(seg2, before, after) {
    const beside = (other, atStart) => {
      if (!other || other.quiet || other.q.beat - other.p.beat < 8) return void 0;
      const all = [other.p.t, ...other.times, other.q.t];
      const near = atStart ? all.slice(0, 9) : all.slice(-9);
      return { period: (near[near.length - 1] - near[0]) / (near.length - 1), beats: near.length - 1 };
    };
    const next = beside(after, true);
    return bend(seg2.times, (seg2.q.t - seg2.p.t) / (seg2.q.beat - seg2.p.beat), next, next ? void 0 : beside(before, false));
  }
  function carryOn(a, grid, hits, pins, between, dir) {
    const end = dir > 0 ? pins[pins.length - 1] : pins[0];
    if (!end?.one) return null;
    const inward = dir > 0 ? [...pins].reverse() : pins;
    const other = inward.find((p) => p.one && Math.abs(end.beat - p.beat) >= 12);
    if (!other) return null;
    const span = Math.abs(end.beat - other.beat);
    const k = Math.min(32, span);
    const near = end.beat - dir * k;
    const nearT = k === span ? other.t : pins.find((p) => p.beat === near)?.t ?? between.get(near);
    if (nearT === void 0) return null;
    const period2 = Math.abs(end.t - nearT) / k;
    if (!(period2 > 0.15)) return null;
    const room = dir > 0 ? a.duration - end.t : end.t;
    const step = (i) => Math.abs(grid.at(end.beat + dir * (i + 1)) - grid.at(end.beat + dir * i));
    const usual = step(0) || period2;
    const times = trackBeats(end.t, Math.ceil(room / period2) + 4, period2, dir, hits, (i) => step(i) / usual);
    return (n) => {
      const i = Math.abs(n - end.beat) - 1;
      return times[i] ?? (times[times.length - 1] ?? end.t) + dir * (i - times.length + 1) * period2;
    };
  }
  function buildBars(a, fixes, pins, first, end) {
    const p = halfParity(a);
    const factor = fixes.period !== void 0 ? 1 : fixes.factor;
    const bpb = fixes.bpb ?? mainMeter(a);
    const ones = pins.filter((x) => x.one).map((x) => x.beat);
    const starts = [];
    const asHeard = fixes.period === void 0 && factor === 1;
    const uniform = a.bars.every((b) => b.bpb === a.bars[0].bpb);
    if (asHeard && a.bars.length && (followsTempo(a) || !uniform && fixes.bpb === void 0)) {
      const heard = fixes.bpb === void 0 ? a.bars : [{ beat: a.bars[0].beat, bpb: fixes.bpb }];
      if (!ones.length && fixes.bpb === void 0) return a.bars.filter((b) => b.beat >= first && b.beat < end);
      return shiftedBars(heard, followsTempo(a) ? countRuns(a) : [], ones, first, end);
    }
    if (!ones.length) {
      const phase = toFactor(a.bars[0]?.beat ?? 0, factor, p);
      for (let n = phase - Math.ceil((phase - first) / bpb) * bpb; n < end; n += bpb) starts.push(n);
    } else {
      for (let n = ones[0] - bpb; n >= first; n -= bpb) starts.unshift(n);
      for (let k = 0; k < ones.length; k++) {
        const until = ones[k + 1] ?? end;
        for (let n = ones[k]; n < until; n += bpb) starts.push(n);
      }
    }
    const inRange = starts.filter((n) => n >= first && n < end);
    return inRange.map((beat, i) => ({ beat, bpb: i + 1 < inRange.length ? inRange[i + 1] - beat : bpb }));
  }
  function shiftedBars(song, runs, ones, first, end) {
    const head = song[0];
    const tail = song[song.length - 1];
    const heard = song.map((b) => ({ ...b }));
    if (song.length === 1) {
      for (let n = head.beat + head.bpb; n < end + 2 * head.bpb; n += head.bpb) heard.push({ beat: n, bpb: head.bpb });
    } else for (let n = tail.beat + tail.bpb; n < end + 2 * tail.bpb; n += tail.bpb) heard.push({ beat: n, bpb: tail.bpb });
    for (let n = head.beat - head.bpb; n > first - 2 * head.bpb; n -= head.bpb) heard.unshift({ beat: n, bpb: head.bpb });
    const place = (b) => `${b.bpb}:${(b.beat % b.bpb + b.bpb) % b.bpb}`;
    const runOf2 = (n) => {
      let i = 0;
      while (i + 1 < runs.length && runs[i + 1][0] <= n) i++;
      return i;
    };
    const size2 = (i) => runs[i] ? runs[i][1] - runs[i][0] : 0;
    const stretches = [];
    for (const b of heard) {
      const last = stretches[stretches.length - 1];
      const prev = last?.[last.length - 1];
      if (last && prev && place(prev) === place(b) && b.beat - prev.beat === prev.bpb && runOf2(prev.beat) === runOf2(b.beat)) last.push(b);
      else stretches.push([b]);
    }
    const holding = (n) => {
      let found = stretches[0];
      for (const s of stretches) if (s[0].beat <= n) found = s;
      return found;
    };
    const slide = (one) => {
      const s = holding(one);
      let by = Infinity;
      for (const b of heard) if (b.bpb === s[0].bpb && place(b) === place(s[0]) && Math.abs(one - b.beat) < Math.abs(by)) by = one - b.beat;
      return by;
    };
    const apart = (n, s) => {
      const i = stretches.indexOf(holding(n));
      const j = stretches.indexOf(s);
      const between = stretches.slice(Math.min(i, j) + 1, Math.max(i, j)).filter((x) => place(x[0]) !== place(s[0]));
      return between.reduce((k, x) => k + x.length, 0) > stretches[i].length;
    };
    const starts = new Set(ones);
    for (const s of stretches) {
      const inside = ones.filter((n) => holding(n) === s);
      const alike = ones.filter((n) => place(holding(n)[0]) === place(s[0]) && size2(runOf2(n)) >= size2(runOf2(s[0].beat)) && !apart(n, s));
      const use = inside.length ? inside : alike;
      for (const b of s) {
        const one = [...use].reverse().find((n2) => n2 <= b.beat + b.bpb / 2) ?? use[0];
        const n = b.beat + (one === void 0 ? 0 : slide(one));
        if (!ones.some((o) => Math.abs(o - n) < 2)) starts.add(n);
      }
    }
    const list2 = [...starts].sort((x, y) => x - y).filter((n) => n >= first && n < end);
    return list2.map((beat, i) => ({ beat, bpb: i + 1 < list2.length ? list2[i + 1] - beat : tail.bpb }));
  }
  function nearestDownbeat(map, n) {
    let best = n;
    let d = Infinity;
    for (const b of map.bars) {
      const x = Math.abs(b.beat - n);
      if (x < d) {
        d = x;
        best = b.beat;
      }
    }
    return best;
  }
  function buildSections(a, fixes, map) {
    const first = map.first;
    const end = first + map.beats.length;
    const p = halfParity(a);
    const convert = (beat) => {
      if (fixes.period === void 0) return toFactor(beat, fixes.factor, p);
      const t2 = a.beats[beat] ?? a.duration;
      return nearestBeat(map, t2);
    };
    const only = a.sections.length === 1 && a.sections[0].label === "Part";
    const named = /^\d+\./.test(a.version) ? soberNames(a) : a.sections;
    const found = only ? [{ ...a.sections[0], label: "Song", conf: 0 }] : named;
    let raw;
    if (fixes.sections) {
      raw = fixes.sections.map((s, i) => {
        let src = found.find((x) => x.label === s.label);
        let conf = 1;
        if (followsTempo(a)) {
          const shared = (x) => Math.min(s.endBeat, convert(x.endBeat)) - Math.max(s.startBeat, convert(x.startBeat));
          src = found.reduce((best, x) => shared(x) > (best ? shared(best) : 0) ? x : best, void 0);
          if (src?.label === s.label) conf = src.conf;
        }
        return { ...s, group: src?.group ?? 100 + i, conf };
      });
    } else {
      raw = found.map((s) => ({
        startBeat: nearestDownbeat(map, convert(s.startBeat)),
        endBeat: nearestDownbeat(map, convert(s.endBeat)),
        label: s.label,
        group: s.group,
        conf: s.conf
      }));
    }
    if (!raw.length && end > first) raw = [{ startBeat: first, endBeat: end, label: "Song", group: 0, conf: 1 }];
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      const s = raw[i];
      const startBeat = out.length ? out[out.length - 1].endBeat : first;
      const endBeat2 = i === raw.length - 1 ? end : Math.min(end, Math.max(startBeat, raw[i + 1].startBeat));
      if (endBeat2 > startBeat) out.push({ ...s, startBeat, endBeat: endBeat2 });
    }
    if (out.length) out[out.length - 1].endBeat = end;
    const letters = /* @__PURE__ */ new Map();
    for (const s of out) {
      if (s.label !== "Part") continue;
      if (!letters.has(s.group)) letters.set(s.group, String.fromCharCode(65 + letters.size % 26));
      s.tag = letters.get(s.group);
    }
    const name = (s) => s.tag ? `Part ${s.tag}` : s.label;
    const twice = new Set(out.filter((s, i) => i > 0 && name(out[i - 1]) === name(s)).map(name));
    const counts = /* @__PURE__ */ new Map();
    for (const s of out) {
      if (!twice.has(name(s))) continue;
      counts.set(name(s), (counts.get(name(s)) ?? 0) + 1);
      s.nr = counts.get(name(s));
    }
    return out;
  }
  function movedSections(a, map, fixes) {
    const { sections: _, ...plain2 } = fixes;
    const grid = applyFixes(a, plain2);
    const starts = map.sections.map((x) => nearestDownbeat(grid, nearestBeat(grid, timeOfBeat(map, x.startBeat))));
    const end = grid.first + grid.beats.length;
    return map.sections.map((x, i) => ({ label: x.label, startBeat: starts[i], endBeat: starts[i + 1] ?? end }));
  }
  var endBeat = (m) => m.first + m.beats.length;
  function timeOfBeat(m, n) {
    const i = n - m.first;
    const len = m.beats.length;
    if (i >= 0 && i < len) return m.beats[i];
    if (len < 2) return 0;
    if (i < 0) return m.beats[0] + i * (m.beats[1] - m.beats[0]);
    if (i === len) return Math.min(m.duration, m.beats[len - 1] + (m.beats[len - 1] - m.beats[len - 2]));
    return m.duration;
  }
  function boundaryTime(m, n) {
    if (n <= m.first) return 0;
    if (n >= endBeat(m)) return m.duration;
    return timeOfBeat(m, n);
  }
  function beatAt(m, t2) {
    let lo = 0;
    let hi = m.beats.length;
    while (lo < hi) {
      const mid = lo + hi >> 1;
      if (m.beats[mid] <= t2 + 1e-4) lo = mid + 1;
      else hi = mid;
    }
    return m.first + lo - 1;
  }
  function nearestBeat(m, t2) {
    if (!m.beats.length) return 0;
    const n = beatAt(m, t2);
    if (n < m.first) return m.first;
    if (n >= endBeat(m) - 1) return endBeat(m) - 1;
    return t2 - timeOfBeat(m, n) <= timeOfBeat(m, n + 1) - t2 ? n : n + 1;
  }
  function barIndexOf(m, n) {
    let lo = 0;
    let hi = m.bars.length;
    while (lo < hi) {
      const mid = lo + hi >> 1;
      if (m.bars[mid].beat <= n) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }
  function positionAt(m, t2) {
    const n = beatAt(m, t2);
    if (!m.beats.length || n < m.first) return { bar: 0, beat: 0, bpb: m.bpb, n, frac: 0 };
    const a = timeOfBeat(m, n);
    const b = timeOfBeat(m, n + 1);
    const frac = b > a ? Math.min(0.999, Math.max(0, (t2 - a) / (b - a))) : 0;
    const bi = barIndexOf(m, n);
    if (bi < 0) {
      const next = m.bars[0];
      const len = next?.bpb ?? m.bpb;
      const beat = next ? len - (next.beat - n) + 1 : 1;
      return { bar: 0, beat: Math.max(1, beat), bpb: len, n, frac };
    }
    const bar = m.bars[bi];
    const beatIn = n - bar.beat;
    return { bar: bi + 1, beat: beatIn % bar.bpb + 1, bpb: bar.bpb, n, frac };
  }
  function bpbAt(m, t2) {
    const i = barIndexOf(m, beatAt(m, t2 + 0.05));
    const bar = m.bars[Math.max(0, Math.min(i, m.bars.length - 2))];
    return bar?.bpb ?? m.bpb;
  }
  function localBpm(m, t2) {
    if (m.beats.length < 2) return 0;
    const i = Math.max(0, Math.min(m.beats.length - 2, beatAt(m, t2) - m.first));
    const from = Math.max(0, i - 4);
    const to = Math.min(m.beats.length - 1, i + 5);
    return 60 * (to - from) / (m.beats[to] - m.beats[from]);
  }
  function medianBpm(m) {
    if (m.beats.length < 2) return 0;
    return 60 / median(m.beats.slice(1).map((t2, i) => t2 - m.beats[i]));
  }
  function sectionIndexAt(m, n) {
    const s = m.sections;
    for (let i = 0; i < s.length; i++) if (n < s[i].endBeat) return i;
    return s.length - 1;
  }
  function nextBarTime(m, t2) {
    for (const b of m.bars) {
      const x = timeOfBeat(m, b.beat);
      if (x > t2 + 1e-3) return x;
    }
    return m.duration;
  }
  function barRange(m, t2, bars) {
    if (!m.bars.length) return [0, m.duration];
    const { from, to } = barBeats(m, t2, bars);
    return [timeOfBeat(m, from), boundaryTime(m, to)];
  }
  function barBeats(m, t2, bars) {
    const bi = Math.max(0, barIndexOf(m, beatAt(m, t2 + 0.02)));
    const first = m.bars[bi];
    const last = m.bars[Math.min(m.bars.length - 1, bi + bars - 1)];
    if (!first || !last) return { from: m.first, to: endBeat(m) };
    return { from: first.beat, to: Math.min(endBeat(m), last.beat + last.bpb) };
  }
  var beatEdge = (m, t2) => t2 > timeOfBeat(m, endBeat(m) - 1) + 0.05 ? endBeat(m) : nearestBeat(m, t2);
  function loopRange(m, from, to) {
    const a = timeOfBeat(m, Math.max(m.first, from));
    let b;
    if (to < endBeat(m)) b = timeOfBeat(m, to);
    else {
      const last = m.bars[m.bars.length - 1];
      b = m.duration;
      if (last) {
        const n = m.beats.length;
        const full = timeOfBeat(m, last.beat) + last.bpb * (m.beats[n - 1] - m.beats[n - 2]);
        if (full <= m.duration + 0.05) b = Math.min(m.duration, full);
        else if (timeOfBeat(m, last.beat) > a + 0.5) b = timeOfBeat(m, last.beat);
      }
    }
    return { a, b: Math.min(m.duration, Math.max(a + 0.2, b)) };
  }
  var loopTimes = (m, loop) => loop.was ?? loopRange(m, loop.from, loop.to);
  function movedLoop(from, to, loop) {
    const r = loopTimes(from, loop);
    const moved = { from: nearestBeat(to, r.a), to: loop.to >= endBeat(from) ? endBeat(to) : beatEdge(to, r.b) };
    const now = loopRange(to, moved.from, moved.to);
    return Math.abs(now.a - r.a) < 0.03 && Math.abs(now.b - r.b) < 0.03 ? moved : { ...moved, was: { a: r.a, b: r.b } };
  }
  function unsureRuns(map) {
    const out = [];
    let from = -1;
    for (let i = 0; i <= map.conf.length; i++) {
      const low = i < map.conf.length && map.conf[i] < map.doubt.below;
      if (low && from < 0) from = i;
      else if (!low && from >= 0) {
        if (i - from >= map.doubt.run) out.push([from, i]);
        from = -1;
      }
    }
    return out;
  }

  // src/beatmap/fixes.ts
  var median2 = (a) => {
    const s = [...a].sort((x, y) => x - y);
    return s.length ? s[s.length >> 1] : 0;
  };
  function periodAt(map, t2) {
    if (map.beats.length < 2) return 0.5;
    const i = Math.max(0, Math.min(map.beats.length - 2, beatAt(map, t2) - map.first));
    const from = Math.max(0, i - 4);
    const to = Math.min(map.beats.length - 1, i + 5);
    return (map.beats[to] - map.beats[from]) / (to - from);
  }
  function beatNumberFor(a, map, pins, t2) {
    let near;
    for (const p of pins) if (!near || Math.abs(p.t - t2) < Math.abs(near.t - t2)) near = p;
    if (!near || followsTempo(a)) return nearestBeat(map, t2);
    return near.beat + countBeats(near.t, t2, periodAt(map, near.t), clearHits(a));
  }
  function compatible(pins, added, period2) {
    return pins.filter((p) => {
      const beats = added.beat - p.beat;
      const secs = added.t - p.t;
      if (beats === 0 || secs === 0 || beats > 0 !== secs > 0) return false;
      const each = secs / beats;
      return each > period2 * 0.7 && each < period2 * 1.45;
    });
  }
  var SAME_BEAT = 0.025;
  var MAGNET = 0.07;
  var onHit = (hits, t2, within) => {
    const h2 = hits[firstOnset(hits, t2 - within)];
    return !!h2 && h2.t <= t2 + within;
  };
  function localOnly(a, map, pin) {
    const by = pin.t - timeOfBeat(map, pin.beat);
    if (Math.abs(by) <= MAGNET) return false;
    const hits = clearHits(a);
    const held3 = (shift) => map.beats.filter((b) => onHit(hits, b + shift, 0.03)).length;
    const now = held3(0);
    return now > map.beats.length / 2 && held3(by) < 0.7 * now;
  }
  function movedElsewhere(before, after, t2) {
    if (!before.found || !after.found) return false;
    const far = periodAt(after, t2) * after.bpb * 4;
    const at = (m, ns) => ns.map((n) => timeOfBeat(m, n)).filter((x) => Math.abs(x - t2) > far);
    const gone = (a, b) => {
      let j = 0;
      return a.filter((x) => {
        while (j + 1 < b.length && Math.abs(b[j + 1] - x) <= Math.abs(b[j] - x)) j++;
        return !(Math.abs((b[j] ?? Infinity) - x) <= 0.03);
      }).length;
    };
    const all = (m) => m.beats.map((_, i) => m.first + i);
    const bars = (m) => m.bars.map((b) => b.beat);
    return gone(at(before, all(before)), after.beats) >= 4 || gone(at(before, bars(before)), bars(after).map((n) => timeOfBeat(after, n))) >= 2;
  }
  function setOne(a, fixes, t2, magnet = true) {
    if (a.beats.length < 2 && fixes.period === void 0) return { fixes, beat: 0 };
    const current = applyFixes(a, fixes);
    const period2 = periodAt(current, t2);
    const bpb = current.bpb;
    const rest = current.pins.filter((p) => Math.abs(p.t - t2) > period2 * bpb * 1.2);
    const map = rest.length === current.pins.length ? current : applyFixes(a, { ...fixes, anchors: rest });
    let plain2;
    const found = () => plain2 ??= applyFixes(a, { ...fixes, anchors: [] });
    let n = beatNumberFor(a, map, rest, t2);
    const trusted = followsTempo(a) && fixes.period === void 0;
    if (trusted && magnet) {
      const grid = timeOfBeat(map, n);
      const off2 = Math.abs(grid - t2);
      const sure = (a.beatConf[n - map.first] ?? 0) >= 0.85;
      if (off2 < SAME_BEAT || off2 < MAGNET && (sure || !onHit(clearHits(a), t2, 5e-3))) t2 = grid;
    }
    let one;
    for (const p of rest) if (p.one && (!one || Math.abs(p.t - t2) < Math.abs(one.t - t2))) one = p;
    const lost = () => countRuns(a).some(([from]) => from > Math.min(one.beat, n) && from <= Math.max(one.beat, n));
    if (one && !(trusted && (a.bars.some((b) => b.bpb !== a.bars[0].bpb) || lost()))) {
      const down = one.beat + Math.round((n - one.beat) / bpb) * bpb;
      if (Math.abs(down - n) === 1) n = down;
    }
    const off = t2 - timeOfBeat(map, n);
    if (trusted && Math.abs(off) > 0.35 * period2) {
      const other = n + Math.sign(off);
      const side = rest.map((p) => p.t - timeOfBeat(found(), p.beat)).find((d) => Math.abs(d) > 0.35 * period2);
      if (side !== void 0 && Math.sign(t2 - timeOfBeat(map, other)) === Math.sign(side)) n = other;
    }
    if (trusted && localOnly(a, map, { beat: n, t: t2 }) && !map.bars.some((b) => b.beat === n)) {
      const bar = map.bars.find((b) => Math.abs(b.beat - n) === 1 && Math.abs(timeOfBeat(map, b.beat) - t2) < 0.75 * period2);
      if (bar) n = bar.beat;
    }
    const pin = { beat: n, t: t2, one: true };
    const kept = compatible(rest, pin, period2);
    const out = { fixes: { ...fixes, anchors: cleanAnchors([...kept, pin]) }, beat: n };
    const odd = oddness(a, fixes, kept, pin, rest.length - kept.length);
    return odd ? { ...out, odd } : out;
  }
  function oddness(a, fixes, pins, added, dropped) {
    const found = applyFixes(a, { ...fixes, anchors: [] });
    const usual = periodAt(found, added.t);
    let worst = 0;
    const before = [...pins].reverse().find((p) => p.beat < added.beat);
    const after = pins.find((p) => p.beat > added.beat);
    for (const p of [before, after]) {
      if (!p) continue;
      const each = (added.t - p.t) / (added.beat - p.beat);
      const percent = (usual / each - 1) * 100;
      if (Math.abs(percent) > Math.abs(worst)) worst = percent;
    }
    return dropped > 0 || Math.abs(worst) > 10 ? { percent: Math.round(worst), dropped } : null;
  }
  function runOf(pins, beat) {
    const i = pins.findIndex((p) => p.beat === beat);
    const out = /* @__PURE__ */ new Set();
    if (i < 0) return out;
    const tapped = (k) => pins[k]?.tap !== void 0;
    out.add(beat);
    if (!tapped(i)) return out;
    for (let k = i - 1; tapped(k) && pins[k + 1].beat - pins[k].beat <= 4; k--) out.add(pins[k].beat);
    for (let k = i + 1; tapped(k) && pins[k].beat - pins[k - 1].beat <= 4; k++) out.add(pins[k].beat);
    return out;
  }
  function nudge(a, fixes, delta, t2, pinBeat) {
    const map = applyFixes(a, fixes);
    if (!map.found) return { fixes, beat: 0 };
    let pins = map.pins;
    if (!pins.length && followsTempo(a) && fixes.period === void 0) {
      const slide = Math.round(((fixes.slide ?? 0) + delta) * 1e3) / 1e3;
      const out = { ...fixes, slide };
      if (!slide) delete out.slide;
      return { fixes: out, beat: nearestBeat(map, t2) };
    }
    if (!pins.length) {
      const n = nearestBeat(map, t2);
      return { fixes: { ...fixes, anchors: [{ beat: n, t: timeOfBeat(map, n) + delta }] }, beat: n };
    }
    let target = pins.find((p) => p.beat === pinBeat);
    if (!target) {
      for (const p of pins) if (!target || Math.abs(p.t - t2) < Math.abs(target.t - t2)) target = p;
    }
    const move = runOf(pins, target.beat);
    pins = pins.map((p) => move.has(p.beat) ? { ...p, t: p.t + delta } : p);
    return { fixes: { ...fixes, anchors: cleanAnchors(pins) }, beat: target.beat };
  }
  function removePin(fixes, beat) {
    const run2 = runOf(cleanAnchors(fixes.anchors), beat);
    return { ...fixes, anchors: fixes.anchors.filter((p) => !run2.has(p.beat)) };
  }
  function setFactor(a, fixes, factor) {
    if (factor === fixes.factor) return fixes;
    const parity = halfParity(a);
    let convert;
    let period2 = fixes.period;
    if (period2 !== void 0) {
      const ratio = factor / fixes.factor;
      convert = (n) => Math.round(n * ratio);
      period2 = period2 / ratio;
    } else convert = (n) => toFactor(fromFactor(n, fixes.factor, parity), factor, parity);
    const anchors = cleanAnchors(fixes.anchors.map((p) => ({ ...p, beat: convert(p.beat) })));
    const sections = fixes.sections?.map((s) => ({ ...s, startBeat: convert(s.startBeat), endBeat: convert(s.endBeat) }));
    const out = { ...fixes, factor, anchors };
    if (sections) out.sections = sections;
    if (period2 !== void 0) out.period = period2;
    return out;
  }
  function setBpb(fixes, bpb, detected) {
    const out = { ...fixes };
    if (bpb === detected) delete out.bpb;
    else out.bpb = bpb;
    return out;
  }
  function tapAlong(a, fixes, rawTaps, magnet = true) {
    const taps = [...rawTaps].sort((x, y) => x - y).filter((t2, i, all) => i === 0 || t2 - all[i - 1] > 0.2);
    if (taps.length < 4) return null;
    const offsets2 = [];
    for (const t2 of taps) {
      const hit = snapToHit(t2 - 0.05, clearHits(a), 0.14);
      if (hit !== t2 - 0.05) offsets2.push(t2 - hit);
    }
    const delay = offsets2.length >= taps.length / 2 ? Math.max(-0.05, Math.min(0.18, median2(offsets2))) : 0.04;
    const times = taps.map((t2) => magnet ? snapToHit(t2 - delay, clearHits(a), 0.07) : t2 - delay);
    const gaps = times.slice(1).map((t2, i) => t2 - times[i]);
    const tapped = median2(gaps);
    if (!(tapped > 0.2 && tapped < 2)) return null;
    const map = applyFixes(a, fixes);
    const steps = gaps.map((g) => Math.max(1, Math.round(g / tapped)));
    const firstT = times[0];
    const lastT = times[times.length - 1];
    const detected = map.found ? periodAt(map, (firstT + lastT) / 2) : 0;
    const regrid = !map.found || Math.abs(tapped / detected - 1) > 0.06;
    let n;
    if (regrid) n = Math.max(0, Math.round((firstT - (a.beats[0] ?? 0)) / tapped));
    else {
      const rest = map.pins.filter((p) => p.t < firstT - tapped || p.t > lastT + tapped);
      n = beatNumberFor(a, map, rest, firstT);
    }
    const beatNumbers = [n];
    for (const s of steps) beatNumbers.push(beatNumbers[beatNumbers.length - 1] + s);
    const added = times.map((t2, i) => ({
      beat: beatNumbers[i],
      t: t2,
      ...i > 0 && i < times.length - 1 ? { tap: true } : {}
    }));
    added[0].tap = false;
    added[added.length - 1].tap = false;
    if (!regrid) {
      const span = [added[0], added[added.length - 1]];
      const keep = map.pins.filter(
        (p) => p.t < firstT - tapped * 0.6 && p.beat < span[0].beat || p.t > lastT + tapped * 0.6 && p.beat > span[1].beat
      );
      return { fixes: { ...fixes, anchors: cleanAnchors([...keep, ...added]) }, delay, used: times.length };
    }
    const where = map.found ? positionAt(map, firstT + tapped * 0.3) : void 0;
    const bpb = map.bpb;
    const toFirstOne = where && where.beat ? (bpb - (nearestBeatPosition(map, firstT) - 1) % bpb) % bpb : 0;
    const oneAt = added.find((p) => p.beat === beatNumbers[0] + toFirstOne) ?? added[0];
    oneAt.one = true;
    const out = { ...fixes, factor: 1, period: tapped, anchors: added };
    delete out.sections;
    if (map.found && map.sections.length) {
      const next = applyFixes(a, out);
      out.sections = map.sections.map((s) => ({
        startBeat: nearestBeat(next, timeOfBeat(map, s.startBeat)),
        endBeat: s.endBeat >= endBeat(map) ? endBeat(next) : nearestBeat(next, timeOfBeat(map, s.endBeat)),
        label: s.label
      }));
    }
    return { fixes: out, delay, used: times.length };
  }
  function nearestBeatPosition(map, t2) {
    const n = nearestBeat(map, t2);
    return positionAt(map, timeOfBeat(map, n) + 1e-3).beat || 1;
  }
  var plain = (map) => map.sections.map((s) => ({ startBeat: s.startBeat, endBeat: s.endBeat, label: s.label }));
  function renameSection(map, fixes, i, label) {
    const sections = plain(map);
    if (!sections[i]) return fixes;
    sections[i].label = label;
    return { ...fixes, sections };
  }
  function moveSectionStart(map, fixes, i, to) {
    const sections = plain(map);
    const cur = sections[i];
    const prev = sections[i - 1];
    if (!cur || !prev) return null;
    const beat = Math.max(prev.startBeat + 1, Math.min(cur.endBeat - 1, to));
    if (beat === cur.startBeat) return null;
    cur.startBeat = beat;
    prev.endBeat = beat;
    return { ...fixes, sections };
  }
  function barStep(map, beat, dir) {
    const i = barIndexOf(map, beat);
    if (dir < 0) {
      const here = map.bars[i];
      if (here && here.beat < beat) return here.beat;
      return map.bars[i - 1]?.beat ?? beat - map.bpb;
    }
    return map.bars[i + 1]?.beat ?? beat + map.bpb;
  }
  var AFTER = {
    Intro: "Verse",
    Verse: "Chorus",
    "Pre-chorus": "Chorus",
    Chorus: "Verse",
    Bridge: "Chorus",
    Break: "Verse",
    Solo: "Chorus"
  };
  function splitSection(map, fixes, beat) {
    const sections = plain(map);
    let at = beat;
    let best = Infinity;
    for (const b of map.bars)
      if (Math.abs(b.beat - beat) < best) {
        best = Math.abs(b.beat - beat);
        at = b.beat;
      }
    const i = sections.findIndex((s2) => at > s2.startBeat && at < s2.endBeat);
    const s = sections[i];
    if (!s) return null;
    const label = i === sections.length - 1 ? "Outro" : AFTER[s.label] ?? "Verse";
    sections.splice(i + 1, 0, { startBeat: at, endBeat: s.endBeat, label });
    s.endBeat = at;
    return { fixes: { ...fixes, sections }, index: i + 1 };
  }
  function mergeSection(map, fixes, i) {
    const sections = plain(map);
    if (i < 1 || !sections[i]) return null;
    sections[i - 1].endBeat = sections[i].endBeat;
    sections.splice(i, 1);
    return { ...fixes, sections };
  }
  var History = class {
    stack = [];
    push(f, on) {
      this.stack.push({ fixes: structuredClone(f), ...on ? { on } : {} });
      if (this.stack.length > 200) this.stack.shift();
    }
    undo() {
      return this.stack.pop()?.fixes;
    }
    /** The grid of the step Undo would bring back. */
    get lastOn() {
      return this.stack[this.stack.length - 1]?.on;
    }
    get size() {
      return this.stack.length;
    }
    clear() {
      this.stack = [];
    }
    /** Renumber the steps made on a grid that has been refined. */
    renumber(from, to, change) {
      this.stack = this.stack.map((s) => s.on === from || !s.on ? { fixes: change(s.fixes), on: to } : s);
    }
  };

  // src/audio/plan.ts
  function isSilentBar(map, loop, pass, songT, every) {
    if (!every || !loop || !map.bars.length) return false;
    const first = barIndexOf(map, beatAt(map, loop.a + 0.02));
    const here = barIndexOf(map, beatAt(map, songT + 2e-3));
    const last = barIndexOf(map, beatAt(map, loop.b - 0.02));
    if (here < first || here > last) return false;
    const ordinal = pass * (last - first + 1) + (here - first);
    return ordinal % every === every - 1;
  }
  function isFillBar(map, loop, bi) {
    const next = map.bars[bi + 1];
    if (bi < 0 || !next || !map.sections.some((s) => s.startBeat === next.beat)) return false;
    return !loop || timeOfBeat(map, next.beat) < loop.b - 0.05 || timeOfBeat(map, map.bars[bi].beat) >= loop.b - 0.05;
  }
  function clickEvents(spans, map, loop, set, from, to) {
    const out = [];
    for (const sp of spans) {
      if (sp.c1 + Math.abs(set.offset) <= from || sp.c0 - Math.abs(set.offset) >= to) continue;
      if (sp.kind === "count") {
        const n = sp.clicks ?? 0;
        const gap = (sp.c1 - sp.c0) / n;
        for (let i = 0; i < n; i++) {
          const at = sp.c0 + i * gap + set.offset;
          if (at >= from && at < to) out.push({ at, kind: i % (sp.bpb ?? 4) === 0 ? "down" : "beat" });
        }
        continue;
      }
      if (!set.on || !map.beats.length) continue;
      const start2 = Math.max(map.first, beatAt(map, sp.s0 - 1e-3));
      for (let n = start2; n < endBeat(map); n++) {
        const t0 = timeOfBeat(map, n);
        if (t0 >= sp.s1 - 1e-3) break;
        const t1 = timeOfBeat(map, n + 1);
        const bi = barIndexOf(map, n);
        const down = bi >= 0 && (n - map.bars[bi].beat) % map.bars[bi].bpb === 0;
        for (let k = 0; k < set.sub; k++) {
          const t2 = t0 + k * (t1 - t0) / set.sub;
          if (t2 < sp.s0 - 1e-3 || t2 >= sp.s1 - 1e-3) continue;
          const at = sp.c0 + (t2 - sp.s0) / sp.rate + set.offset;
          if (at < from || at >= to) continue;
          if (isSilentBar(map, loop, sp.pass, t2, set.silentEvery)) continue;
          const fill = !k && !!set.cue && isFillBar(map, loop, bi);
          out.push({ at, kind: k ? "sub" : fill ? down ? "filldown" : "fill" : down ? "down" : "beat" });
        }
      }
    }
    return out.sort((x, y) => x.at - y.at);
  }
  function whereAt(spans, c) {
    let sp = spans[0];
    if (!sp) return null;
    for (const s of spans) {
      if (s.c0 > c) break;
      sp = s;
    }
    if (sp.kind === "count") {
      const n = sp.clicks ?? 1;
      const i = Math.max(0, Math.min(n - 1, Math.floor((c - sp.c0) / (sp.c1 - sp.c0) * n)));
      return { t: sp.s0, pass: sp.pass, count: i % (sp.bpb ?? 4) + 1, countOf: n };
    }
    const t2 = sp.s0 + Math.max(0, Math.min(sp.c1, c) - sp.c0) * sp.rate;
    return { t: Math.min(t2, sp.s1), pass: sp.pass, heard: sp.rate };
  }
  function clockOf(spans, s, after) {
    for (const sp of spans) {
      if (sp.kind !== "song" || s < sp.s0 - 1e-6 || s >= sp.s1) continue;
      const c = sp.c0 + (s - sp.s0) / sp.rate;
      if (c >= after) return c;
    }
    return null;
  }
  function playClick(ctx, dest, at, kind, accent) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    const fill = kind === "fill" || kind === "filldown";
    o.type = fill ? "square" : kind === "sub" ? "triangle" : "sine";
    o.frequency.value = fill ? kind === "filldown" ? 2900 : 2350 : kind === "down" ? accent ? 1760 : 1320 : kind === "beat" ? 1320 : 960;
    const peak = fill ? 0.5 : kind === "down" ? accent ? 1 : 0.7 : kind === "beat" ? 0.7 : 0.32;
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(peak, at + 15e-4);
    g.gain.exponentialRampToValueAtTime(1e-4, at + 0.055);
    o.connect(g).connect(dest);
    o.start(at);
    o.stop(at + 0.07);
    return o;
  }

  // src/audio/player.ts
  var defaultOptions = () => ({ countIn: 0, countEvery: false, leadIn: 0, repeat: true });
  var defaultClick = () => ({ on: true, sub: 1, offset: 0, silentEvery: 0 });

  // src/audio/stretch/wsola.ts
  var hopSize = (sampleRate) => Math.round(sampleRate * 0.0174);
  function inputRange(origin, rate, sampleRate, outFrom, outTo) {
    const margin = Math.round(sampleRate * 0.25);
    return [Math.floor(origin + outFrom * rate) - margin, Math.ceil(origin + outTo * rate) + margin];
  }
  function stretch(req) {
    const { input, inputOffset, origin, rate, sampleRate, onsets, outFrom, outTo } = req;
    const H = hopSize(sampleRate);
    const N = 2 * H;
    const delta = Math.round(sampleRate * 0.012);
    const pre = Math.round(sampleRate * 3e-3);
    const post = Math.round(sampleRate * 0.012);
    const guard = Math.round(sampleRate * 0.014);
    const channels = input.length;
    const len = input[0].length;
    const mono = new Float32Array(len);
    for (const ch of input) for (let i = 0; i < len; i++) mono[i] = mono[i] + ch[i] / channels;
    const win = new Float32Array(N);
    for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
    const count = outTo - outFrom;
    const out = input.map(() => new Float32Array(count));
    const add = (k, pos) => {
      const at = k * H - outFrom;
      const from = pos - inputOffset;
      const i0 = Math.max(0, -at, -from);
      const i1 = Math.min(N, count - at, len - from);
      for (let c = 0; c < channels; c++) {
        const src = input[c];
        const dst = out[c];
        for (let i = i0; i < i1; i++) dst[at + i] = dst[at + i] + src[from + i] * win[i];
      }
    };
    const similarity = (a, b, step) => {
      let x = a - inputOffset;
      let y = b - inputOffset;
      let dot = 0;
      let norm = 1e-9;
      for (let i = 0; i < H; i += step, x += step, y += step) {
        const u = mono[x] ?? 0;
        dot += u * (mono[y] ?? 0);
        norm += u * u;
      }
      return dot / Math.sqrt(norm);
    };
    const outPos = (onset) => Math.round((onset - origin) / rate);
    let next = 0;
    const k0 = Math.round(outFrom / H);
    const k1 = Math.ceil(outTo / H);
    let prev;
    if (req.prev !== null) {
      prev = req.prev;
      add(k0 - 1, prev);
    } else {
      prev = origin - H;
      add(-1, prev);
    }
    while (next < onsets.length && outPos(onsets[next]) + post <= k0 * H) next++;
    let last = prev;
    for (let k = k0; k < k1; k++) {
      const start2 = k * H;
      while (next < onsets.length && outPos(onsets[next]) + post <= start2) next++;
      const nominal = origin + Math.round(start2 * rate);
      let pos;
      const hit = onsets[next];
      if (hit !== void 0 && start2 + N > outPos(hit) - pre) {
        pos = hit - (outPos(hit) - start2);
      } else {
        let lo = nominal - delta;
        let hi = nominal + delta;
        if (hit !== void 0 && hi > hit - N) {
          hi = hit - N;
          lo = Math.min(lo, hi - delta);
        }
        const before = onsets[next - 1];
        if (before !== void 0 && lo < before + guard) {
          lo = before + guard;
          hi = Math.max(hi, lo + delta);
        }
        const target = prev + H;
        let best = -Infinity;
        pos = Math.max(lo, Math.min(hi, nominal));
        for (let p = lo; p <= hi; p += 4) {
          const v = similarity(p, target, 4);
          if (v > best) {
            best = v;
            pos = p;
          }
        }
        const coarse = pos;
        best = -Infinity;
        for (let p = Math.max(lo, coarse - 3); p <= Math.min(hi, coarse + 3); p++) {
          const v = similarity(p, target, 2);
          if (v > best) {
            best = v;
            pos = p;
          }
        }
      }
      add(k, pos);
      prev = pos;
      if (start2 < outTo) last = pos;
    }
    return { output: out, prev: last };
  }
  function protectedOnsets(onsets, sampleRate) {
    const out = [];
    for (const o of onsets) {
      if (o.strength < 0.22) continue;
      const s = Math.round(o.t * sampleRate);
      const last = out[out.length - 1];
      if (last && s - last.s < sampleRate * 0.08) {
        if (o.strength > last.strength * 1.5) out[out.length - 1] = { s, strength: o.strength };
      } else out.push({ s, strength: o.strength });
    }
    return out.map((x) => x.s);
  }

  // src/audio/buffer-player.ts
  var SEAM = 8e-3;
  var KEEP = 100;
  var Pass = class {
    constructor(player, from, to, rate, loops) {
      this.player = player;
      this.from = from;
      this.to = to;
      this.rate = rate;
      this.loops = loops;
      const sr = player.sampleRate;
      const hop = hopSize(sr);
      this.total = Math.max(1, Math.round((to - from) * sr / rate));
      this.first = Math.ceil(1.5 * sr / hop) * hop;
      this.size = Math.ceil(6 * sr / hop) * hop;
    }
    /** Rendered sound; a hole means it was never made or has been let go. */
    chunks = [];
    total;
    /** Where each chunk carries on from, which is all that is needed to make it again. */
    prevs = [null];
    busy = null;
    first;
    size;
    index(frame) {
      return frame < this.first ? 0 : 1 + Math.floor((frame - this.first) / this.size);
    }
    bounds(i) {
      const start2 = i === 0 ? 0 : this.first + (i - 1) * this.size;
      const end = i === 0 ? this.first : start2 + this.size;
      return [start2, end >= this.total - 4096 ? this.total : end];
    }
    get count() {
      let i = 0;
      while (this.bounds(i)[1] < this.total) i++;
      return i + 1;
    }
    /** Seconds of sound held now. */
    get held() {
      let frames = 0;
      for (const c of this.chunks) frames += c?.length ?? 0;
      return frames / this.player.sampleRate;
    }
    /**
     * Make chunk i ready. A chunk continues the one before it, so the first time
     * they are made in order; after that any one can be made again on its own.
     */
    async ensure(i) {
      const want = Math.min(i, this.count - 1);
      while (!this.chunks[want]) {
        const next = this.prevs[want] !== void 0 ? want : this.prevs.length - 1;
        if (!this.busy) this.busy = this.render(next).finally(() => this.busy = null);
        await this.busy;
        if (next < want - 1 && this.total > KEEP * this.player.sampleRate) this.chunks[next - 1] = void 0;
      }
    }
    /** In a long stretch, keep only what is around chunk i. */
    trim(i) {
      if (this.total <= KEEP * this.player.sampleRate) return;
      const n = this.count;
      this.chunks.forEach((c, k) => {
        const ahead = this.loops ? (k - i + n) % n : k - i;
        if (c && k !== i - 1 && !(ahead >= 0 && ahead <= 2)) this.chunks[k] = void 0;
      });
    }
    async render(i) {
      const [outFrom, outTo] = this.bounds(i);
      const p = this.player;
      const sr = p.sampleRate;
      const origin = Math.round(this.from * sr);
      const [a, b] = inputRange(origin, this.rate, sr, outFrom, outTo);
      const inputOffset = Math.max(0, a);
      const result = await p.renderer({
        input: p.slice(inputOffset, b),
        inputOffset,
        origin,
        rate: this.rate,
        sampleRate: sr,
        onsets: p.onsets,
        outFrom,
        outTo,
        prev: this.prevs[i]
      });
      this.prevs[i + 1] = result.prev;
      if (this.loops && outTo === this.total) p.seam(result.output, origin);
      const buf = p.ctx.createBuffer(result.output.length, outTo - outFrom, sr);
      result.output.forEach((d, c) => buf.getChannelData(c).set(d));
      this.chunks[i] = buf;
    }
  };
  var BufferPlayer = class {
    constructor(ctx, buffer, onsets, renderer, out = {}) {
      this.ctx = ctx;
      this.buffer = buffer;
      this.onsets = onsets;
      this.renderer = renderer;
      this.sampleRate = buffer.sampleRate;
      this.songGain = ctx.createGain();
      this.songGain.connect(out.song ?? ctx.destination);
      this.clickGain = ctx.createGain();
      this.clickGain.gain.value = 0.7;
      this.clickGain.connect(out.click ?? ctx.destination);
    }
    kind = "buffer";
    playing = false;
    sampleRate;
    rate = 1;
    wanted = 1;
    pos = 0;
    map = null;
    loop = null;
    opts = defaultOptions();
    clickSet = defaultClick();
    accent = true;
    spans = [];
    sources = [];
    clicks = [];
    cursor = null;
    /** Where the timeline ends so far, in audio-clock samples. */
    horizon = 0;
    clicksUntil = 0;
    timer = 0;
    passes = /* @__PURE__ */ new Map();
    regions = /* @__PURE__ */ new Map();
    token = 0;
    listeners = [];
    songGain;
    clickGain;
    lastPass = 0;
    starting = false;
    get duration() {
      return this.buffer.duration;
    }
    /** Swap the sound under the same timeline (with or without drums). */
    setBuffer(buffer) {
      if (buffer === this.buffer) return;
      const t2 = this.playing ? this.state().t : this.pos;
      this.buffer = buffer;
      this.passes.clear();
      this.regions.clear();
      if (this.playing) {
        this.token++;
        this.rate = this.wanted;
        this.restart(t2, 0);
      }
      this.emit("state");
    }
    /** Drum hits to protect when stretching; known once the analysis is in. */
    setOnsets(onsets) {
      this.onsets = onsets;
      if (!this.playing) this.passes.clear();
    }
    on(fn) {
      this.listeners.push(fn);
    }
    emit(e) {
      for (const fn of this.listeners) fn(e);
    }
    slice(from, to) {
      const out = [];
      const n = Math.min(this.buffer.length, to) - from;
      for (let c = 0; c < this.buffer.numberOfChannels; c++) {
        const a = new Float32Array(Math.max(1, n));
        this.buffer.copyFromChannel(a, c, from);
        out.push(a);
      }
      return out;
    }
    /** Fade the end of a loop into the sound just before its start, so the join is smooth. */
    seam(data, origin) {
      const f = Math.min(Math.round(SEAM * this.sampleRate), data[0].length);
      const pre = new Float32Array(f);
      data.forEach((d, c) => {
        pre.fill(0);
        const ch = Math.min(c, this.buffer.numberOfChannels - 1);
        const from = origin - f;
        if (from >= 0) this.buffer.copyFromChannel(pre, ch, from);
        else if (origin > 0) this.buffer.copyFromChannel(pre.subarray(-from), ch, 0);
        const at = d.length - f;
        for (let i = 0; i < f; i++) {
          const w = (i + 1) / (f + 1);
          d[at + i] = d[at + i] * (1 - w) + pre[i] * w;
        }
      });
    }
    region(a, b) {
      const sr = this.sampleRate;
      const key = `${a.toFixed(5)}|${b.toFixed(5)}`;
      let buf = this.regions.get(key);
      if (buf) return buf;
      const origin = Math.round(a * sr);
      const n = Math.max(1, Math.round((b - a) * sr));
      const data = this.slice(origin, origin + n).map((d) => {
        if (d.length === n) return d;
        const full = new Float32Array(n);
        full.set(d.subarray(0, n));
        return full;
      });
      this.seam(data, origin);
      buf = this.ctx.createBuffer(data.length, n, sr);
      data.forEach((d, c) => buf.getChannelData(c).set(d));
      this.regions.clear();
      this.regions.set(key, buf);
      return buf;
    }
    passFor(from, to, rate, loops) {
      const key = `${from.toFixed(5)}|${to.toFixed(5)}|${rate}|${loops}`;
      let p = this.passes.get(key);
      if (p) {
        this.passes.delete(key);
      } else p = new Pass(this, from, to, rate, loops);
      this.passes.set(key, p);
      let held3 = [...this.passes.values()].reduce((n, x) => n + x.held, 0);
      for (const [k, old] of this.passes) {
        if (old === p || this.passes.size <= 4 && held3 <= KEEP) break;
        held3 -= old.held;
        this.passes.delete(k);
      }
      return p;
    }
    /** Seconds of slowed sound held now, for the tests. */
    get heldSeconds() {
      return [...this.passes.values()].reduce((n, x) => n + x.held, 0);
    }
    /* ---------- Building the timeline ---------- */
    frames(c, rate) {
      return Math.max(1, Math.round((c.to - c.from) * this.sampleRate / rate));
    }
    /** Where playback would start from position t, given the loop and options. */
    cursorAt(t2, rate, count) {
      const sr = this.sampleRate;
      const L = this.loop;
      const make = (from, to, kind, at2) => ({
        from,
        to,
        kind,
        frame: Math.max(0, Math.round((at2 - from) * sr / rate)),
        pass: 0,
        count,
        done: false
      });
      if (L) {
        if (t2 >= L.a - 0.02 && t2 < L.b - 0.05) return make(L.a, L.b, "loop", Math.max(L.a, t2));
        const lead = this.leadStart(L);
        if (lead < L.a - 0.05) return make(lead, L.a, "lead", t2 > lead && t2 < L.a ? t2 : lead);
        return make(L.a, L.b, "loop", L.a);
      }
      const at = t2 >= this.duration - 0.1 ? 0 : t2;
      return make(at, this.duration, "once", at);
    }
    leadStart(L) {
      const m = this.map;
      if (!this.opts.leadIn || !m || !m.bars.length) return L.a;
      const i = barIndexOf(m, beatAt(m, L.a + 0.02));
      const bar = m.bars[Math.max(0, i - this.opts.leadIn)];
      return Math.min(L.a, m.beats[bar.beat - m.first] ?? L.a);
    }
    /** Append the next piece. False when it is still being rendered. */
    addPiece() {
      const c = this.cursor;
      const sr = this.sampleRate;
      const now = this.ctx.currentTime;
      if (this.horizon < now * sr) this.horizon = Math.ceil((now + 0.04) * sr);
      const c0 = this.horizon / sr;
      const s = c.from + c.frame * this.rate / sr;
      if (c.count > 0 && this.map && this.map.beats.length > 1) {
        const bpb = bpbAt(this.map, s);
        const clicks = c.count * bpb;
        const len = Math.round(clicks * periodAt(this.map, s) * sr / this.rate);
        this.spans.push({ kind: "count", c0, c1: (this.horizon + len) / sr, s0: s, s1: s, rate: this.rate, pass: c.pass, clicks, bpb });
        this.horizon += len;
        c.count = 0;
        return true;
      }
      c.count = 0;
      const total = this.frames(c, this.rate);
      let buf;
      let offset;
      let n;
      if (this.rate === 1) {
        if (c.kind === "loop") {
          buf = this.region(c.from, c.to);
          offset = c.frame;
          n = buf.length - c.frame;
        } else {
          buf = this.buffer;
          offset = Math.round(c.from * sr) + c.frame;
          n = Math.min(total - c.frame, buf.length - offset);
        }
      } else {
        const pass = this.passFor(c.from, c.to, this.rate, c.kind === "loop");
        const i = pass.index(Math.min(c.frame, total - 1));
        const chunk = pass.chunks[i];
        pass.trim(i);
        void pass.ensure(c.kind === "loop" && i + 1 >= pass.count ? 0 : i + 1).catch(() => this.emit("error"));
        if (!chunk) {
          void pass.ensure(i).then(() => this.playing && this.pump(), () => this.emit("error"));
          return false;
        }
        const [start2] = pass.bounds(i);
        buf = chunk;
        offset = c.frame - start2;
        n = chunk.length - offset;
      }
      if (n > 0) {
        const node = this.ctx.createBufferSource();
        node.buffer = buf;
        node.connect(this.songGain);
        node.start(c0, offset / sr, n / sr);
        const c1 = (this.horizon + n) / sr;
        this.sources.push({ node, c0, c1 });
        this.spans.push({ kind: "song", c0, c1, s0: s, s1: Math.min(c.to, c.from + (c.frame + n) * this.rate / sr), rate: this.rate, pass: c.pass });
        this.horizon += n;
      }
      c.frame += Math.max(0, n);
      if (c.frame >= total || n <= 0) this.endOfPass(c);
      return true;
    }
    endOfPass(c) {
      const L = this.loop;
      if (c.kind === "lead" && L) Object.assign(c, { from: L.a, to: L.b, kind: "loop", frame: 0 });
      else if (c.kind === "loop" && L && this.opts.repeat)
        Object.assign(c, { from: L.a, to: L.b, frame: 0, pass: c.pass + 1, count: this.opts.countEvery ? this.opts.countIn : 0 });
      else c.done = true;
    }
    pump(songAhead = 2.5) {
      if (!this.cursor) return;
      const until = (this.ctx.currentTime + songAhead) * this.sampleRate;
      let guard = 0;
      while (!this.cursor.done && this.horizon < until && guard++ < 200) if (!this.addPiece()) break;
      this.scheduleClicks(this.ctx.currentTime + (typeof document !== "undefined" && document.hidden ? 2.5 : 0.6));
    }
    scheduleClicks(until) {
      if (!this.map) return;
      const off = this.clickSet.offset;
      const end = this.cursor?.done ? until : Math.min(until, this.horizon / this.sampleRate - Math.max(0, -off));
      if (end <= this.clicksUntil) return;
      const now = this.ctx.currentTime;
      for (const e of clickEvents(this.spans, this.map, this.loop, this.clickSet, this.clicksUntil, end)) {
        if (e.at < now - 5e-3) continue;
        this.clicks.push({ node: playClick(this.ctx, this.clickGain, Math.max(e.at, now), e.kind, this.accent), at: e.at });
      }
      this.clicksUntil = end;
      if (this.clicks.length > 80) this.clicks = this.clicks.filter((c) => c.at > now - 0.2);
    }
    dropClicks(from) {
      this.clicks = this.clicks.filter((c) => {
        if (c.at < from) return true;
        try {
          c.node.stop();
          c.node.disconnect();
        } catch {
        }
        return false;
      });
      this.clicksUntil = Math.min(this.clicksUntil, from);
    }
    replanClicks() {
      if (!this.playing) return;
      const from = this.ctx.currentTime + 0.012;
      this.dropClicks(from);
      this.clicksUntil = from;
      this.pump();
    }
    silence() {
      for (const s of this.sources) {
        try {
          s.node.stop();
          s.node.disconnect();
        } catch {
        }
      }
      this.sources = [];
      this.spans = [];
      this.dropClicks(0);
    }
    /** Throw the timeline away and build a new one from position t. */
    restart(t2, count) {
      this.silence();
      this.cursor = this.cursorAt(t2, this.rate, count);
      this.horizon = Math.ceil((this.ctx.currentTime + 0.05) * this.sampleRate);
      this.clicksUntil = this.ctx.currentTime;
      this.pump();
    }
    /* ---------- Transport ---------- */
    async play() {
      if (this.playing || this.starting) return;
      this.starting = true;
      const token = ++this.token;
      try {
        this.rate = this.wanted;
        if (this.rate !== 1) {
          const c = this.cursorAt(this.pos, this.rate, 0);
          const pass = this.passFor(c.from, c.to, this.rate, c.kind === "loop");
          this.emit("state");
          await pass.ensure(pass.index(c.frame));
          if (token !== this.token) return;
        }
        this.playing = true;
        this.lastPass = 0;
        this.restart(this.pos, this.opts.countIn);
        if (typeof window !== "undefined" && !("startRendering" in this.ctx)) this.timer = window.setInterval(() => this.tick(), 25);
        this.emit("state");
      } finally {
        this.starting = false;
      }
    }
    tick() {
      if (!this.playing) return;
      this.pump();
      const now = this.ctx.currentTime;
      if (this.cursor?.done && now >= this.horizon / this.sampleRate) {
        const L = this.loop;
        this.pause();
        this.pos = L ? L.a : 0;
        this.emit("ended");
        return;
      }
      const w = whereAt(this.spans, this.audible());
      if (w && w.pass > this.lastPass) {
        this.lastPass = w.pass;
        this.emit("loop");
      }
      while (this.spans.length > 1 && this.spans[1].c0 < now - 1) this.spans.shift();
      this.sources = this.sources.filter((s) => s.c1 > now - 0.5);
    }
    pause() {
      this.token++;
      if (this.playing) this.pos = this.state().t;
      this.playing = false;
      this.rate = this.wanted;
      clearInterval(this.timer);
      this.silence();
      this.cursor = null;
      this.emit("state");
    }
    seek(t2) {
      this.pos = Math.max(0, Math.min(this.duration - 0.02, t2));
      if (this.playing) {
        this.rate = this.wanted;
        this.token++;
        this.restart(this.pos, 0);
      }
      this.emit("state");
    }
    setMap(map) {
      this.map = map;
      this.replanClicks();
    }
    setClick(c, accent, volume) {
      this.clickSet = c;
      this.accent = accent;
      this.clickGain.gain.value = volume;
      this.replanClicks();
    }
    setOptions(o) {
      const before = this.opts;
      this.opts = o;
      if (this.playing && (before.repeat !== o.repeat || before.countEvery !== o.countEvery)) this.restart(this.state().t, 0);
    }
    /** `soft`: the same loop with its edges refined; take them from the next time round, without a jump. */
    setLoop(loop, soft = false) {
      const same = loop && this.loop && Math.abs(loop.a - this.loop.a) < 1e-4 && Math.abs(loop.b - this.loop.b) < 1e-4;
      if (same || !loop && !this.loop) return;
      const t2 = this.state().t;
      const gentle = soft && this.playing && loop && this.loop;
      this.loop = loop;
      if (gentle) {
        if (this.rate !== 1) void this.passFor(loop.a, loop.b, this.rate, true).ensure(0).catch(() => this.emit("error"));
        return;
      }
      const inside = loop && t2 >= loop.a - 0.02 && t2 < loop.b - 0.05;
      if (this.playing) {
        this.restart(!loop || inside ? t2 : this.leadStart(loop), 0);
      } else if (loop && !inside) this.pos = this.leadStart(loop);
      this.emit("state");
    }
    setRate(rate, atWrap = false) {
      if (rate === this.wanted) return;
      this.wanted = rate;
      const token = ++this.token;
      if (!this.playing) {
        this.rate = rate;
        this.emit("state");
        return;
      }
      this.emit("state");
      if (rate === this.rate) return;
      void this.switchRate(rate, token, atWrap && !!this.loop).catch(() => this.emit("error"));
    }
    /** Keep the old speed going until the new one is ready, then change at a bar line. */
    async switchRate(rate, token, atWrap) {
      const stale = () => token !== this.token || !this.playing;
      for (let attempt = 0; attempt < 8; attempt++) {
        const L = this.loop;
        const here = this.state().t;
        let target = this.map && this.map.bars.length ? nextBarTime(this.map, here + 0.35 * this.rate) : here + 0.5 * this.rate;
        if (L && here < L.b && (atWrap || target >= L.b - 0.05)) target = L.a;
        if (target >= this.duration - 0.2) {
          this.rate = rate;
          this.restart(here, 0);
          this.emit("state");
          return;
        }
        const inLoop = !!L && target >= L.a - 0.02;
        const from = inLoop ? L.a : target;
        const to = inLoop ? L.b : L && target < L.a ? L.a : this.duration;
        const frame = Math.round((target - from) * this.sampleRate / rate);
        if (rate !== 1) {
          const pass2 = this.passFor(from, to, rate, inLoop);
          await pass2.ensure(pass2.index(frame));
          if (stale()) return;
        }
        this.pump(12);
        const cut = clockOf(this.spans, target === L?.a ? L.a + 1e-4 : target, this.ctx.currentTime + 0.03);
        if (cut === null) continue;
        const at = target === L?.a ? cut - 1e-4 / this.rate : cut;
        const cutFrame = Math.round(at * this.sampleRate);
        const c = cutFrame / this.sampleRate;
        for (const s of this.sources) {
          if (s.c0 >= c - 1e-4) {
            s.node.stop();
            s.node.disconnect();
          } else if (s.c1 > c) {
            s.node.stop(c);
            s.c1 = c;
          }
        }
        this.sources = this.sources.filter((s) => s.c0 < c - 1e-4);
        const pass = this.spans.find((s) => s.c1 >= c)?.pass ?? this.cursor?.pass ?? 0;
        const newPass = target === L?.a ? (whereAt(this.spans, c - 0.02)?.pass ?? 0) + 1 : pass;
        this.spans = this.spans.filter((s) => s.c0 < c - 1e-4);
        const last = this.spans[this.spans.length - 1];
        if (last && last.c1 > c) {
          last.c1 = c;
          last.s1 = last.s0 + (c - last.c0) * last.rate;
        }
        this.rate = rate;
        this.cursor = { from, to, kind: inLoop ? "loop" : to === this.duration ? "once" : "lead", frame, pass: newPass, count: 0, done: false };
        this.horizon = cutFrame;
        this.dropClicks(c - 5e-3);
        this.clicksUntil = c - 5e-3;
        this.pump();
        this.emit("state");
        return;
      }
      if (!stale()) {
        this.rate = rate;
        this.restart(this.state().t, 0);
        this.emit("state");
      }
    }
    /** The audio-clock time that is reaching the speakers now. */
    audible() {
      const ctx = this.ctx;
      const now = ctx.currentTime;
      if (typeof ctx.getOutputTimestamp === "function") {
        const ts = ctx.getOutputTimestamp();
        if (ts.contextTime && ts.performanceTime) {
          const t2 = ts.contextTime + (performance.now() - ts.performanceTime) / 1e3;
          if (Math.abs(t2 - now) < 0.4) return Math.min(t2, now);
        }
      }
      return now - (ctx.outputLatency || ctx.baseLatency || 0);
    }
    state() {
      const w = this.playing ? whereAt(this.spans, this.audible()) : null;
      return {
        t: w?.t ?? this.pos,
        pass: w?.pass ?? 0,
        count: w?.count,
        countOf: w?.countOf,
        heard: w?.heard,
        playing: this.playing,
        rate: this.rate,
        wanted: this.wanted
      };
    }
    /** For offline rendering: lay the whole timeline out up to `seconds`. */
    async schedule(seconds) {
      this.rate = this.wanted;
      this.playing = true;
      this.cursor = this.cursorAt(this.pos, this.rate, this.opts.countIn);
      this.horizon = 0;
      this.clicksUntil = 0;
      let guard = 0;
      while (!this.cursor.done && this.horizon < seconds * this.sampleRate && guard++ < 5e3) {
        if (this.rate !== 1) {
          const c = this.cursor;
          const pass = this.passFor(c.from, c.to, this.rate, c.kind === "loop");
          await pass.ensure(pass.index(c.frame));
        }
        this.addPiece();
      }
      this.scheduleClicks(seconds);
      return this.spans.map((s) => ({ ...s }));
    }
    destroy() {
      this.pause();
      this.songGain.disconnect();
      this.clickGain.disconnect();
      this.passes.clear();
      this.regions.clear();
      this.listeners = [];
    }
  };

  // src/audio/media-player.ts
  var MediaPlayer = class {
    constructor(ctx, blob, length) {
      this.ctx = ctx;
      this.length = length;
      this.url = URL.createObjectURL(blob);
      this.el = new Audio(this.url);
      this.el.preload = "auto";
      this.el.preservesPitch = true;
      this.el.addEventListener("pause", () => {
        if (!this.playing || this.counting || this.el.ended) return;
        this.pause();
        this.emit("stopped");
      });
      if (ctx) {
        this.clickGain = ctx.createGain();
        this.clickGain.gain.value = 0.7;
        this.clickGain.connect(ctx.destination);
      }
    }
    kind = "media";
    playing = false;
    el;
    url;
    map = null;
    loop = null;
    opts = defaultOptions();
    clickSet = defaultClick();
    accent = true;
    rate = 1;
    timer = 0;
    until = 0;
    pass = 0;
    counting = null;
    listeners = [];
    clickGain = null;
    nodes = [];
    get duration() {
      return this.length || this.el.duration || 0;
    }
    on(fn) {
      this.listeners.push(fn);
    }
    emit(e) {
      for (const fn of this.listeners) fn(e);
    }
    setMap(map) {
      this.map = map;
      this.stopClicks();
    }
    setClick(c, accent, volume) {
      this.clickSet = c;
      this.accent = accent;
      if (this.clickGain) this.clickGain.gain.value = volume;
      this.stopClicks();
    }
    setOptions(o) {
      this.opts = o;
    }
    setLoop(loop, soft = false) {
      const gentle = soft && this.playing && !!loop && !!this.loop;
      this.loop = loop;
      if (gentle) return;
      if (loop && (this.el.currentTime < loop.a - 0.02 || this.el.currentTime >= loop.b - 0.05)) this.seek(loop.a);
      this.pass = 0;
      this.emit("state");
    }
    atWrap = null;
    setRate(rate, atWrap = false) {
      if (atWrap && this.playing && this.loop) {
        this.atWrap = rate;
        return;
      }
      this.atWrap = null;
      this.rate = rate;
      this.el.playbackRate = rate;
      this.el.preservesPitch = true;
      this.stopClicks();
      this.emit("state");
    }
    stopClicks() {
      for (const n of this.nodes) {
        try {
          n.stop();
          n.disconnect();
        } catch {
        }
      }
      this.nodes = [];
      this.until = this.ctx?.currentTime ?? 0;
    }
    async play() {
      if (this.playing) return;
      const L = this.loop;
      if (L && (this.el.currentTime < L.a - 0.02 || this.el.currentTime >= L.b - 0.05)) this.el.currentTime = L.a;
      this.playing = true;
      this.pass = 0;
      this.until = this.ctx?.currentTime ?? 0;
      const ctx = this.ctx;
      const bars = this.opts.countIn;
      if (ctx && bars && this.map && this.map.beats.length > 1) {
        const bpb = bpbAt(this.map, this.el.currentTime);
        const clicks = bars * bpb;
        const c0 = ctx.currentTime + 0.05;
        this.counting = { c0, c1: c0 + clicks * periodAt(this.map, this.el.currentTime) / this.rate, clicks, bpb };
      } else await this.start();
      clearInterval(this.timer);
      this.timer = window.setInterval(() => this.tick(), 25);
      this.emit("state");
    }
    async start() {
      try {
        this.el.playbackRate = this.rate;
        await this.el.play();
      } catch {
        this.pause();
        this.emit("error");
      }
    }
    tick() {
      if (!this.playing) return;
      const ctx = this.ctx;
      const L = this.loop;
      let span = null;
      if (this.counting && ctx) {
        const c = this.counting;
        span = { kind: "count", c0: c.c0, c1: c.c1, s0: 0, s1: 0, rate: this.rate, pass: 0, clicks: c.clicks, bpb: c.bpb };
        if (ctx.currentTime >= c.c1 - 0.02) {
          this.counting = null;
          void this.start();
        }
      } else if (!this.el.paused) {
        const t2 = this.el.currentTime;
        if (L && t2 >= L.b - 0.02 * this.rate) {
          if (this.opts.repeat) {
            this.el.currentTime = L.a;
            this.pass++;
            this.stopClicks();
            if (this.atWrap !== null) this.setRate(this.atWrap);
            this.emit("loop");
          } else {
            this.pause();
            this.el.currentTime = L.a;
            this.emit("ended");
          }
          return;
        }
        if (ctx) span = { kind: "song", c0: ctx.currentTime, c1: ctx.currentTime + 0.5, s0: t2, s1: Math.min(L?.b ?? this.duration, t2 + 0.5 * this.rate), rate: this.rate, pass: this.pass };
      }
      if (this.el.ended) {
        this.pause();
        this.el.currentTime = 0;
        this.emit("ended");
        return;
      }
      if (span && ctx && this.map && this.clickGain) {
        const to = ctx.currentTime + 0.15;
        for (const e of clickEvents([span], this.map, L, this.clickSet, Math.max(this.until, ctx.currentTime), to))
          this.nodes.push(playClick(ctx, this.clickGain, e.at, e.kind, this.accent));
        this.until = to;
        if (this.nodes.length > 40) this.nodes.splice(0, 20);
      }
    }
    pause() {
      this.playing = false;
      this.counting = null;
      clearInterval(this.timer);
      this.el.pause();
      this.stopClicks();
      this.emit("state");
    }
    seek(t2) {
      this.el.currentTime = Math.max(0, Math.min(this.duration - 0.05, t2));
      this.stopClicks();
      this.emit("state");
    }
    state() {
      const c = this.counting;
      const s = { t: this.el.currentTime, pass: this.pass, playing: this.playing, rate: this.rate, wanted: this.atWrap ?? this.rate, heard: this.rate };
      if (c && this.ctx) {
        const i = Math.max(0, Math.min(c.clicks - 1, Math.floor((this.ctx.currentTime - c.c0) / (c.c1 - c.c0) * c.clicks)));
        s.count = i % c.bpb + 1;
        s.countOf = c.clicks;
      }
      return s;
    }
    destroy() {
      this.pause();
      this.clickGain?.disconnect();
      this.el.removeAttribute("src");
      this.el.load();
      URL.revokeObjectURL(this.url);
      this.listeners = [];
    }
  };

  // src/audio/demo.ts
  var DEMO_BPM = 96;
  var PLAN = [["Intro", 4], ["Verse", 8], ["Chorus", 8], ["Bridge", 4], ["Chorus", 8], ["Outro", 2]];
  function demoFacts(duration) {
    const be = 60 / DEMO_BPM;
    const beats = [];
    for (let i = 0; i * be < duration - 0.02; i++) beats.push(i * be);
    const bars = [];
    for (let i = 0; i < beats.length; i += 4) bars.push({ beat: i, bpb: 4 });
    const groups = ["Intro", "Verse", "Chorus", "Bridge", "Outro"];
    let bar = 0;
    const sections = PLAN.map(([label, len], i) => {
      const s = { startBeat: bar * 4, endBeat: i === PLAN.length - 1 ? beats.length : (bar + len) * 4, label, group: groups.indexOf(label), conf: 1 };
      bar += len;
      return s;
    });
    return { beats, bars, sections, bpm: DEMO_BPM };
  }
  function biquad(x, type, f, q, sr) {
    const w = 2 * Math.PI * f / sr;
    const alpha = Math.sin(w) / (2 * q);
    const c = Math.cos(w);
    const a0 = 1 + alpha;
    const b = type === "lowpass" ? [(1 - c) / 2, 1 - c, (1 - c) / 2] : type === "highpass" ? [(1 + c) / 2, -1 - c, (1 + c) / 2] : [alpha, 0, -alpha];
    const b0 = b[0] / a0;
    const b1 = b[1] / a0;
    const b2 = b[2] / a0;
    const a1 = -2 * c / a0;
    const a2 = (1 - alpha) / a0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const v = x[i];
      const y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1;
      x1 = v;
      y2 = y1;
      y1 = y;
      x[i] = y;
    }
    return x;
  }
  async function renderDemo(ctx) {
    const sr = ctx.sampleRate;
    const be = 60 / DEMO_BPM;
    const ba = 4 * be;
    const nbars = PLAN.reduce((a, p) => a + p[1], 0);
    const buffer = ctx.createBuffer(2, Math.ceil((nbars * ba + 2) * sr), sr);
    const L = new Float32Array(buffer.length);
    const R = new Float32Array(buffer.length);
    let seed = 12345;
    const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
    const n = (seconds) => Math.ceil(seconds * sr);
    const env = (t2, dec) => t2 < 2e-3 ? t2 / 2e-3 : Math.pow(8e-4, (t2 - 2e-3) / (dec - 2e-3));
    const mix = (sound, at, gain, pan = 0) => {
      const s = Math.round(at * sr);
      const gl = gain * Math.cos((pan + 1) * Math.PI / 4) * Math.SQRT2;
      const gr = gain * Math.sin((pan + 1) * Math.PI / 4) * Math.SQRT2;
      for (let i = 0; i < sound.length && s + i < L.length; i++) {
        L[s + i] = L[s + i] + sound[i] * gl;
        R[s + i] = R[s + i] + sound[i] * gr;
      }
    };
    const noise = (seconds, type, f, q) => {
      const x = new Float32Array(n(seconds));
      for (let i = 0; i < x.length; i++) x[i] = random() * 2 - 1;
      biquad(x, type, f, q, sr);
      for (let i = 0; i < x.length; i++) x[i] = x[i] * env(i / sr, seconds);
      return x;
    };
    const kickSound = new Float32Array(n(0.42));
    for (let i = 0, phase = 0; i < kickSound.length; i++) {
      const t2 = i / sr;
      phase += 2 * Math.PI * (t2 < 0.13 ? 150 * Math.pow(42 / 150, t2 / 0.13) : 42) / sr;
      kickSound[i] = Math.sin(phase) * env(t2, 0.42);
    }
    const snareSound = noise(0.2, "bandpass", 1800, 0.7);
    for (let i = 0, phase = 0; i < n(0.1); i++) {
      const t2 = i / sr;
      phase += 220 * Math.pow(160 / 220, Math.min(1, t2 / 0.08)) / sr;
      snareSound[i] = snareSound[i] * 1.3 + (2 * Math.abs(2 * (phase % 1) - 1) - 1) * 0.5 * env(t2, 0.1);
    }
    const closedHat = noise(0.045, "highpass", 7500, 0.7);
    const openHat = noise(0.28, "highpass", 7500, 0.7);
    const crashSound = noise(1.6, "highpass", 4500, 0.7);
    const kick = (t2, v = 1) => mix(kickSound, t2, v * 0.8);
    const snare = (t2, v = 0.8) => mix(snareSound, t2, v * 0.65);
    const hat = (t2, v = 0.22, open = false) => mix(open ? openHat : closedHat, t2, v, 0.25);
    const crash2 = (t2) => mix(crashSound, t2, 0.3, -0.2);
    const tone = (t2, f, d, v, cutoff, attack, pan = 0) => {
      const x = new Float32Array(n(d));
      const release = Math.min(d * 0.2, 0.1);
      for (let i = 0, phase = 0; i < x.length; i++) {
        const s = i / sr;
        phase += f / sr;
        const gain = Math.min(1, s / attack, Math.max(0, (d - s) / release));
        x[i] = (2 * (phase % 1) - 1) * gain;
      }
      mix(biquad(x, "lowpass", cutoff, 0.7, sr), t2, v, pan);
    };
    const bass = (t2, f, d, v = 0.3) => tone(t2, f, d, v * 0.8, 420, 0.01);
    const pad = (t2, fs, d, v) => fs.forEach((f, k) => tone(t2, f * (1 + (k - 1) * 4e-3), d, v * 0.8, 1400, 0.08, (k - 1) * 0.4));
    const prog = [
      [55, [220, 261.63, 329.63]],
      [43.65, [174.61, 220, 261.63]],
      [65.41, [196, 261.63, 329.63]],
      [49, [196, 246.94, 293.66]]
    ];
    let bar = 0;
    for (const [name, len] of PLAN) {
      for (let b = 0; b < len; b++, bar++) {
        const t2 = bar * ba;
        const [root, ch] = prog[bar % 4];
        const last = b === len - 1;
        if (name === "Intro") {
          for (let k = 0; k < 8; k++) hat(t2 + k * be / 2, k % 2 ? 0.1 : 0.18);
          pad(t2, ch, ba, 0.05);
        } else if (name === "Verse") {
          kick(t2);
          kick(t2 + 1.5 * be, 0.8);
          kick(t2 + 2 * be);
          snare(t2 + be);
          if (!last) snare(t2 + 3 * be);
          for (let k = 0; k < 8; k++) hat(t2 + k * be / 2, k % 2 ? 0.12 : 0.22);
          for (let k = 0; k < 8; k++) bass(t2 + k * be / 2, root * (k === 6 ? 1.5 : 1), be / 2 * 0.9, 0.27);
          pad(t2, ch, ba, 0.03);
        } else if (name === "Chorus") {
          if (b === 0) crash2(t2);
          for (let k = 0; k < 4; k++) kick(t2 + k * be);
          snare(t2 + be, 1);
          if (!last) snare(t2 + 3 * be, 1);
          for (let k = 0; k < 4; k++) hat(t2 + (k + 0.5) * be, 0.2, true);
          for (let k = 0; k < 8; k++) bass(t2 + k * be / 2, root * (k % 2 ? 2 : 1), be / 2 * 0.9, 0.3);
          pad(t2, ch.map((f) => f * 2), ba, 0.06);
        } else if (name === "Bridge") {
          kick(t2);
          snare(t2 + 2 * be, 0.9);
          for (let k = 0; k < 4; k++) hat(t2 + k * be, 0.16);
          bass(t2, root, ba * 0.95, 0.24);
          pad(t2, ch, ba, 0.07);
        } else {
          if (b === 0) {
            kick(t2);
            crash2(t2);
          }
          pad(t2, ch, ba * (last ? 1.6 : 1), 0.06);
          bass(t2, root, ba, 0.24);
        }
        if (last && name !== "Outro") for (let k = 0; k < 4; k++) snare(t2 + 3 * be + k * be / 4, 0.35 + k * 0.15);
      }
      await new Promise((r) => setTimeout(r, 0));
    }
    for (const ch of [L, R]) for (let i = 0; i < ch.length; i++) ch[i] = Math.tanh(ch[i] * 0.9) * 0.95;
    buffer.getChannelData(0).set(L);
    buffer.getChannelData(1).set(R);
    return buffer;
  }
  function wavBlob(b) {
    const ch = b.numberOfChannels;
    const n = b.length;
    const ab = new ArrayBuffer(44 + n * ch * 2);
    const v = new DataView(ab);
    const w = (o, s) => {
      for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
    };
    w(0, "RIFF");
    v.setUint32(4, 36 + n * ch * 2, true);
    w(8, "WAVE");
    w(12, "fmt ");
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, ch, true);
    v.setUint32(24, b.sampleRate, true);
    v.setUint32(28, b.sampleRate * ch * 2, true);
    v.setUint16(32, ch * 2, true);
    v.setUint16(34, 16, true);
    w(36, "data");
    v.setUint32(40, n * ch * 2, true);
    const out = new Int16Array(ab, 44);
    for (let c = 0; c < ch; c++) {
      const d = b.getChannelData(c);
      for (let i = 0; i < n; i++) out[i * ch + c] = Math.max(-1, Math.min(1, d[i])) * 32767;
    }
    return new Blob([ab], { type: "audio/wav" });
  }

  // src/audio/stretch/client.ts
  function workerRenderer() {
    let worker = null;
    let seq = 0;
    const waiting2 = /* @__PURE__ */ new Map();
    const inline = async (r) => stretch(r);
    let broken = false;
    const start2 = () => {
      worker = new Worker("stretch.worker.js");
      worker.onmessage = (e) => {
        const w = waiting2.get(e.data.id);
        waiting2.delete(e.data.id);
        if (!w) return;
        if (e.data.result) w.resolve(e.data.result);
        else w.reject(new Error(e.data.error));
      };
      worker.onerror = () => {
        broken = true;
        for (const w of waiting2.values()) w.reject(new Error("stretch worker failed"));
        waiting2.clear();
      };
    };
    return (request) => {
      if (broken) return inline(request);
      try {
        if (!worker) start2();
      } catch {
        broken = true;
        return inline(request);
      }
      const id = ++seq;
      return new Promise((resolve, reject) => {
        waiting2.set(id, { resolve, reject });
        worker.postMessage({ id, request }, request.input.map((a) => a.buffer));
      });
    };
  }

  // src/beatmap/rebase.ts
  var median3 = (a) => {
    const s = [...a].sort((x, y) => x - y);
    return s.length ? s[s.length >> 1] : 0;
  };
  function refOf(a, fixes) {
    const map = applyFixes(a, fixes);
    if (!map.found) return { period: 0, secs: [] };
    return {
      period: periodAt(map, fixes.anchors[0]?.t ?? map.duration / 2),
      secs: (fixes.sections ?? []).map((s) => timeOfBeat(map, s.startBeat))
    };
  }
  function nearestBar(map, n) {
    let best = n;
    for (const b of map.bars) if (Math.abs(b.beat - n) <= 1 && (best === n || Math.abs(b.beat - n) < Math.abs(best - n))) best = b.beat;
    return best;
  }
  function adopt(fixes, ref, a) {
    if (isEmptyFixes(fixes) || a.beats.length < 2) return fixes;
    const out = { ...fixes };
    delete out.slide;
    if (out.period === void 0 && ref.period > 0) {
      const ratio = median3(a.beats.slice(1).map((t2, i) => t2 - a.beats[i])) / ref.period;
      out.factor = ratio > 1.5 ? 2 : ratio < 0.67 ? 0.5 : 1;
    }
    const plain2 = { ...out, anchors: [] };
    delete plain2.sections;
    const pins = cleanAnchors(fixes.anchors);
    if (pins.length && out.period === void 0) {
      const map = applyFixes(a, plain2);
      const first = pins[0];
      const base = nearestBeat(map, first.t);
      out.anchors = pins.map((p) => ({ ...p, beat: base + (p.beat - first.beat) }));
    }
    if (fixes.sections && ref.secs.length === fixes.sections.length) {
      const map = applyFixes(a, { ...plain2, anchors: out.anchors });
      const starts = ref.secs.map((t2, i) => i === 0 ? map.first : nearestBar(map, nearestBeat(map, t2)));
      out.sections = fixes.sections.map((s, i) => ({ label: s.label, startBeat: starts[i], endBeat: starts[i + 1] ?? endBeat(map) }));
    }
    return out;
  }
  var rebase = (fixes, from, to) => adopt(fixes, refOf(from, fixes), to);
  var sameGrid = (x, y) => x === y || x.beats.length === y.beats.length && x.beats.every((t2, i) => Math.abs(t2 - y.beats[i]) < 5e-3);

  // src/profiles/model.ts
  var GOALS = [5, 10, 15, 20, 30];
  var TARGETS = [80, 90, 100, 110];
  var KEEP_DAYS = 60;
  var defaultSettings = () => ({ goal: 10, passes: 2, target: 100, upd: 0 });
  var emptyProgress = () => ({ log: {}, set: defaultSettings(), climb: {}, extra: {} });
  var num = (v, lo, hi, d = 0) => {
    const n = typeof v === "number" || typeof v === "string" ? Number(v) : NaN;
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
  };
  var object = (v) => v && typeof v === "object" && !Array.isArray(v) ? v : {};
  var dayKey = (d = /* @__PURE__ */ new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  function dayAgo(n, now = /* @__PURE__ */ new Date()) {
    const d = new Date(now);
    d.setDate(d.getDate() - n);
    return dayKey(d);
  }
  function cleanLog(value) {
    const out = {};
    for (const [k, v] of Object.entries(object(value))) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(k) || !v || typeof v !== "object") continue;
      const e = object(v);
      out[k] = { s: Math.round(num(e.s, 0, 86400)), l: Math.round(num(e.l, 0, 5e3)), r: Math.round(num(e.r, 0, 300)), m: e.m ? 1 : 0 };
    }
    return out;
  }
  function cleanSettings(value) {
    const v = object(value);
    const d = defaultSettings();
    return {
      goal: GOALS.includes(v.goal) ? v.goal : d.goal,
      passes: [2, 3, 4].includes(v.passes) ? v.passes : d.passes,
      target: TARGETS.includes(v.target) ? v.target : d.target,
      upd: num(v.upd, 0, 4e15)
    };
  }
  function cleanBests(value) {
    const out = {};
    for (const [song, list2] of Object.entries(object(value))) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(song) || !Array.isArray(list2)) continue;
      const ok = list2.map((x) => object(x)).filter((x) => typeof x.a === "number" && typeof x.b === "number" && typeof x.p === "number").map((x) => ({ a: num(x.a, 0, 36e3), b: num(x.b, 0, 36e3), p: Math.round(num(x.p, 30, 200)), at: num(x.at, 0, 4e15) })).slice(0, 60);
      if (ok.length) out[song] = ok;
    }
    return out;
  }
  function cleanProgress(value) {
    const { log, set, climb, extra, ...rest } = object(value);
    return { log: cleanLog(log), set: cleanSettings(set), climb: cleanBests(climb), extra: { ...object(extra), ...rest } };
  }
  function mergeLog(a, b) {
    const out = { ...a };
    for (const [k, y] of Object.entries(b)) {
      const x = out[k];
      out[k] = x ? { s: Math.max(x.s, y.s), l: Math.max(x.l, y.l), r: Math.max(x.r, y.r), m: x.m || y.m ? 1 : 0 } : y;
    }
    return out;
  }
  var sameStretch = (x, y) => Math.abs(x.a - y.a) < 2 && Math.abs(x.b - y.b) < 2;
  function addBest(bests, song, next) {
    const list2 = [...bests[song] ?? []];
    const i = list2.findIndex((x) => sameStretch(x, next));
    const old = list2[i];
    if (!old) list2.push(next);
    else if (next.p > old.p) list2[i] = { ...next };
    return { ...bests, [song]: list2 };
  }
  function mergeBests(a, b) {
    let out = a;
    for (const [song, list2] of Object.entries(b)) for (const best of list2) out = addBest(out, song, best);
    return out;
  }
  function mergeProgress(a, b) {
    return {
      log: mergeLog(a.log, b.log),
      set: b.set.upd > a.set.upd ? b.set : a.set,
      climb: mergeBests(a.climb, b.climb),
      extra: { ...b.extra, ...a.extra }
    };
  }
  function prune(p, now = /* @__PURE__ */ new Date()) {
    const keep = dayAgo(KEEP_DAYS, now);
    const log = {};
    for (const [k, v] of Object.entries(p.log)) if (k >= keep) log[k] = v;
    return { ...p, log };
  }
  function streak(log, now = /* @__PURE__ */ new Date()) {
    let n = 0;
    for (let i = log[dayKey(now)]?.m ? 0 : 1; i < 400 && log[dayAgo(i, now)]?.m; i++) n++;
    return n;
  }
  var stable = (v) => JSON.stringify(
    v,
    (_, x) => x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => p < q ? -1 : 1)) : x
  );
  var normName = (v) => String(v ?? "").replace(/\s+/g, " ").trim().replace(/[^\p{L}\p{M}\p{N} '’.-]/gu, "").slice(0, 20).trim();
  function newId() {
    const a = crypto.getRandomValues(new Uint8Array(8));
    return "u" + Array.from(a, (x) => (x % 36).toString(36)).join("");
  }

  // src/shared/fixmerge.ts
  var MAX = 30;
  var newRev = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (x) => x.toString(16).padStart(2, "0")).join("");
  var hasWork = (f) => f.anchors.length > 0 || f.factor !== 1 || f.bpb !== void 0 || f.sections !== void 0 || f.period !== void 0 || !!f.slide;
  function nextVersion(prev, fixes, ref, an, upd = Date.now()) {
    return {
      fixes,
      ref,
      an,
      upd,
      rev: newRev(),
      parents: prev ? [prev.rev, ...prev.parents].slice(0, MAX) : [],
      dropped: prev?.dropped ?? []
    };
  }
  function merge(mine, theirs) {
    if (!theirs) return { mine, push: mine, lost: null };
    if (!mine) return { mine: theirs, push: null, lost: null };
    if (mine.rev === theirs.rev) return { mine, push: null, lost: null };
    const lostMine = hasWork(mine.fixes) ? mine : null;
    if (stable(mine.fixes) === stable(theirs.fixes) && mine.an === theirs.an) return { mine: theirs, push: null, lost: null };
    if (theirs.dropped.includes(mine.rev)) return { mine: theirs, push: null, lost: lostMine };
    if (theirs.parents.includes(mine.rev)) return { mine: theirs, push: null, lost: null };
    if (mine.parents.includes(theirs.rev)) return { mine, push: mine, lost: null };
    const theirsWins = theirs.upd > mine.upd || theirs.upd === mine.upd && theirs.rev > mine.rev;
    if (theirsWins) return { mine: theirs, push: null, lost: lostMine };
    const joined = {
      ...mine,
      rev: newRev(),
      parents: [mine.rev, theirs.rev, ...mine.parents, ...theirs.parents].slice(0, MAX),
      dropped: [theirs.rev, ...mine.dropped, ...theirs.dropped].slice(0, MAX)
    };
    return { mine: joined, push: joined, lost: null };
  }
  function readVersion(v) {
    if (!v || typeof v !== "object") return null;
    const o = v;
    const f = o.fixes;
    const beat = (n) => typeof n === "number" && Number.isInteger(n) && Math.abs(n) < 1e6;
    const time = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n < 36e3;
    const revs = (a) => Array.isArray(a) ? a.filter((x) => typeof x === "string" && x.length <= 40).slice(0, MAX) : [];
    if (typeof o.rev !== "string" || !f || !Array.isArray(f.anchors) || ![0.5, 1, 2].includes(f.factor)) return null;
    const fixes = {
      factor: f.factor,
      anchors: f.anchors.filter((p) => p && beat(p.beat) && time(p.t)).slice(0, 600).map((p) => ({ beat: p.beat, t: p.t, ...p.one ? { one: true } : {}, ...p.tap === void 0 ? {} : { tap: !!p.tap } }))
    };
    if ([3, 4, 6].includes(f.bpb)) fixes.bpb = f.bpb;
    if (typeof f.period === "number" && f.period > 0.2 && f.period < 2) fixes.period = f.period;
    if (typeof f.slide === "number" && Math.abs(f.slide) < 2) fixes.slide = f.slide;
    if (Array.isArray(f.sections))
      fixes.sections = f.sections.filter((s) => s && beat(s.startBeat) && beat(s.endBeat) && typeof s.label === "string").slice(0, 80).map((s) => ({ startBeat: s.startBeat, endBeat: s.endBeat, label: s.label.slice(0, 40) }));
    const ref = o.ref;
    return {
      fixes,
      ref: { period: time(ref?.period) ? ref.period : 0, secs: Array.isArray(ref?.secs) ? ref.secs.filter(time).slice(0, 80) : [] },
      an: typeof o.an === "string" ? o.an.slice(0, 40) : "",
      rev: o.rev.slice(0, 40),
      parents: revs(o.parents),
      dropped: revs(o.dropped),
      upd: typeof o.upd === "number" && Number.isFinite(o.upd) ? o.upd : 0
    };
  }

  // src/store/prefs.ts
  function defaultPrefs(language) {
    return {
      lang: /^hu/i.test(language) ? "hu" : "en",
      theme: "light",
      stage: "auto",
      sub: 1,
      accent: true,
      click: true,
      volume: 0.7,
      offset: 0,
      silentEvery: 0,
      countIn: 0,
      countBars: 1,
      countEvery: false,
      leadIn: 0,
      repeat: true,
      shortcuts: true,
      magnet: true,
      basicSound: false,
      fillCue: false,
      waveBars: 0,
      share: true
    };
  }
  var KEY = "gl2_prefs";
  var LAST = "gl2_last";
  var TOLD = "gl2_told";
  var toldHere = false;
  var told = {
    get() {
      try {
        return toldHere || localStorage.getItem(TOLD) === "1";
      } catch {
        return toldHere;
      }
    },
    set() {
      toldHere = true;
      try {
        localStorage.setItem(TOLD, "1");
      } catch {
      }
    }
  };
  function loadPrefs(language = navigator.language || "en") {
    const d = defaultPrefs(language);
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) || "{}");
      for (const k of Object.keys(d))
        if (typeof saved[k] === typeof d[k]) d[k] = saved[k];
    } catch {
    }
    return d;
  }
  function savePrefs(p) {
    try {
      localStorage.setItem(KEY, JSON.stringify(p));
    } catch {
    }
  }
  var lastSong = {
    get() {
      try {
        return localStorage.getItem(LAST);
      } catch {
        return null;
      }
    },
    set(id) {
      try {
        localStorage.setItem(LAST, id);
      } catch {
      }
    }
  };

  // src/store/running.ts
  var KEY2 = "gl2_search";
  var lockName = (tab) => `gl2-search-${tab}`;
  function searchGuard(storage, locks, tab) {
    let release = null;
    const read2 = (engine) => {
      try {
        const v = JSON.parse(storage.getItem(KEY2) || "null");
        if (v?.engine === engine) return { engine, died: Number(v.died) || 0, live: Array.isArray(v.live) ? v.live : [] };
      } catch {
      }
      return { engine, died: 0, live: [] };
    };
    const write2 = (note) => {
      try {
        if (note) storage.setItem(KEY2, JSON.stringify(note));
        else storage.removeItem(KEY2);
      } catch {
      }
    };
    const sweep = async (engine) => {
      const held3 = await locks.held();
      const note = read2(engine);
      const alive = note.live.filter((id) => id === tab ? !!release : held3?.has(lockName(id)));
      note.died += note.live.length - alive.length;
      note.live = alive;
      return note;
    };
    const drop = () => {
      release?.();
      release = null;
    };
    const end = (cleared) => {
      drop();
      try {
        const v = JSON.parse(storage.getItem(KEY2) || "null");
        if (!v) return;
        v.live = v.live.filter((id) => id !== tab);
        if (cleared) v.died = 0;
        write2(v.died || v.live.length ? v : null);
      } catch {
        write2(null);
      }
    };
    return {
      /** How many searches in a row died with the page. */
      async died(engine) {
        const note = await sweep(engine);
        if (note.died || note.live.length) write2(note);
        return note.died;
      },
      async start(engine) {
        const note = await sweep(engine);
        drop();
        release = locks.hold(lockName(tab));
        note.live = [...note.live.filter((id) => id !== tab), tab];
        write2(note);
      },
      /** The search came to an end: this device can do it. */
      done: () => end(true),
      /** Stopped by choice, or the page was closed properly. */
      left: () => end(false),
      /** Try again, asked for by hand. */
      reset() {
        drop();
        write2(null);
      }
    };
  }
  var webLocks = {
    hold(name) {
      let release = () => {
      };
      const until = new Promise((r) => release = r);
      navigator.locks?.request(name, () => until).catch(() => {
      });
      return release;
    },
    async held() {
      try {
        const all = await navigator.locks.query();
        return new Set((all.held ?? []).map((l) => l.name ?? ""));
      } catch {
        return null;
      }
    }
  };
  var running = searchGuard(
    {
      getItem: (k) => localStorage.getItem(k),
      setItem: (k, v) => localStorage.setItem(k, v),
      removeItem: (k) => localStorage.removeItem(k)
    },
    webLocks,
    Math.random().toString(36).slice(2)
  );

  // src/store/tags.ts
  function readTags(buffer) {
    const out = {};
    try {
      const b = new Uint8Array(buffer);
      if (b.length < 10 || b[0] !== 73 || b[1] !== 68 || b[2] !== 51) return out;
      const version = b[3];
      if (version < 3 || version > 4) return out;
      const safe = (i) => (b[i] & 127) << 21 | (b[i + 1] & 127) << 14 | (b[i + 2] & 127) << 7 | b[i + 3] & 127;
      const end = Math.min(b.length, 10 + safe(6));
      let p = 10;
      if (b[5] & 64) p += version === 4 ? safe(10) : 4 + new DataView(buffer).getUint32(10);
      while (p + 10 <= end) {
        const id = String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
        const size2 = version === 4 ? safe(p + 4) : new DataView(buffer).getUint32(p + 4);
        if (!/^[A-Z0-9]{4}$/.test(id) || size2 <= 0 || p + 10 + size2 > end) break;
        const data = b.subarray(p + 10, p + 10 + size2);
        if (id === "TIT2") out.title = text(data);
        else if (id === "TPE1") out.artist = text(data);
        else if (id === "APIC" && !out.cover && size2 < 3e6) out.cover = picture(data);
        p += 10 + size2;
      }
    } catch {
    }
    return out;
  }
  function decoder(enc) {
    return new TextDecoder(enc === 1 ? "utf-16" : enc === 2 ? "utf-16be" : enc === 3 ? "utf-8" : "windows-1252");
  }
  function text(data) {
    const s = decoder(data[0]).decode(data.subarray(1)).split("\0")[0].trim();
    return s ? s.slice(0, 200) : void 0;
  }
  function picture(data) {
    const enc = data[0];
    let i = 1;
    while (i < data.length && data[i]) i++;
    const mime = new TextDecoder("windows-1252").decode(data.subarray(1, i));
    i += 2;
    if (enc === 1 || enc === 2) {
      while (i + 1 < data.length && (data[i] || data[i + 1])) i += 2;
      i += 2;
    } else {
      while (i < data.length && data[i]) i++;
      i++;
    }
    if (!/^image\/(jpe?g|png|webp|gif)$/i.test(mime) || i >= data.length) return void 0;
    return new Blob([data.slice(i)], { type: mime });
  }
  function fromFileName(name) {
    const base = name.replace(/\.[^.]+$/, "").replace(/_/g, " ").trim() || name;
    const parts = base.split(" - ");
    return parts.length > 1 ? { artist: parts[0].trim(), title: parts.slice(1).join(" - ").trim() } : { artist: "", title: base };
  }

  // src/app/session.ts
  var DEMO_ID = "demo";
  var usable = (a) => !!a && a.beats.length > 1;
  var isAudio = (file) => /^audio\//.test(file.type) || /\.(mp3|wav|flac|ogg|oga|m4a|aac|aif|aiff|opus|webm)$/i.test(file.name);
  function monoOf(b) {
    const out = new Float32Array(b.length);
    for (let c = 0; c < b.numberOfChannels; c++) {
      const d = b.getChannelData(c);
      for (let i = 0; i < out.length; i++) out[i] = out[i] + d[i] / b.numberOfChannels;
    }
    return out;
  }
  var yieldToPage = () => new Promise((r) => setTimeout(r, 0));
  var Session = class {
    constructor(store, prefs) {
      this.store = store;
      this.prefs = prefs;
    }
    song = null;
    player = null;
    status = { kind: "ready" };
    loop = null;
    /** Speed asked for, in percent. */
    speed = 100;
    songs = [];
    audio = null;
    renderer = workerRenderer();
    buffer = null;
    job = null;
    /** The drums-off sound, lined up with the song. */
    alt = null;
    drums = true;
    /** Play options that hold for a while, over the settings (Speed Climb). */
    override = null;
    /** Fix beat is open: the player's loop is set aside, and kept up to date. */
    fixing = false;
    /** The engine cached results are looked up by. Tests swap it. */
    engine = ENGINE_VERSION;
    /** How long a search may stay silent. Tests shorten it. */
    stallMs = STALL_MS;
    /** This device cannot run the engine at all. */
    unsupported = false;
    /** A search that used two workers ran into trouble: use one from now on. */
    oneWorker = false;
    token = 0;
    /** Counts the player's corrections, so that nothing is put over a newer one. */
    edits = 0;
    listeners = [];
    noticeFns = [];
    saveTimer = 0;
    /** The sound just checked while adding a file, so it is not decoded twice. */
    checked = null;
    on(fn) {
      this.listeners.push(fn);
    }
    onNotice(fn) {
      this.noticeFns.push(fn);
    }
    emit(c) {
      for (const fn of this.listeners) fn(c);
    }
    notice(text3) {
      for (const fn of this.noticeFns) fn({ text: text3 });
    }
    context() {
      if (!this.audio) {
        this.audio = new AudioContext({ latencyHint: "interactive" });
        const nav = navigator;
        if (nav.audioSession) nav.audioSession.type = "playback";
        this.watchSound(this.audio);
      }
      return this.audio;
    }
    /** The sound's own clock, in seconds. It stands still while nothing can be heard. */
    get soundTime() {
      return this.audio?.currentTime ?? 0;
    }
    /**
     * A call, another app or a pulled-out cable can stop the sound without a word.
     * Then the player is paused, so the screen says what is true.
     */
    watchSound(ctx) {
      const check = () => {
        if (ctx.state !== "running") this.interrupted();
      };
      ctx.addEventListener("statechange", check);
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) check();
      });
      const devices = navigator.mediaDevices;
      if (!devices?.enumerateDevices) return;
      const count = async () => (await devices.enumerateDevices()).filter((d) => d.kind === "audiooutput").length;
      let outputs = 0;
      void count().then((n) => outputs = n, () => {
      });
      devices.addEventListener("devicechange", () => {
        void count().then((n) => {
          const fewer = n < outputs;
          outputs = n;
          if (fewer) this.interrupted();
        }, () => {
        });
      });
    }
    interrupted() {
      if (!this.player?.playing) return;
      this.player.pause();
      this.persistNow();
      this.notice("soundStopped");
    }
    async refreshList() {
      this.songs = await this.store.songs();
    }
    /* ---------- Opening songs ---------- */
    demoRecord() {
      return { id: DEMO_ID, title: "", artist: "", ext: "WAV", size: 0, added: 0, duration: 0, lastPos: 0, speed: 100, loop: null };
    }
    close() {
      if (this.job) running.left();
      this.job?.cancel();
      this.job = null;
      this.player?.destroy();
      this.player = null;
      this.buffer = null;
      this.alt = null;
      this.drums = true;
      this.override = null;
      this.fixing = false;
      this.song = null;
      this.loop = null;
    }
    async open(id, resume = false) {
      const token = ++this.token;
      this.persistNow();
      this.close();
      const demo = id === DEMO_ID;
      const saved = await this.store.song(id);
      const record = saved ?? (demo ? this.demoRecord() : void 0);
      if (token !== this.token) return;
      if (!record) return this.open(DEMO_ID);
      lastSong.set(id);
      this.speed = record.speed || 100;
      this.status = { kind: "loading", title: record.title, demo };
      this.emit("song");
      this.emit("status");
      let buffer = null;
      let blob;
      try {
        if (demo) buffer = await renderDemo(this.context());
        else {
          blob = await this.store.audio(id);
          if (!blob) {
            if (token !== this.token) return;
            this.status = { kind: "error", error: "missing", title: record.title };
            this.emit("status");
            return;
          }
          const ready = this.checked?.id === id ? this.checked.buffer : null;
          this.checked = null;
          buffer = ready ?? await this.context().decodeAudioData(await blob.arrayBuffer());
        }
      } catch (err) {
        console.warn(err);
      }
      if (token !== this.token) return;
      let fixes = await this.store.fixes(id) ?? emptyFixes();
      const meta = await this.store.meta(id);
      if (token !== this.token) return;
      if (buffer) {
        this.buffer = buffer;
        record.duration = buffer.duration;
      }
      this.player = await this.makePlayer(buffer, blob, record.duration);
      if (token !== this.token) return;
      if (!demo && !!record.broken === !!this.player) {
        record.broken = !this.player;
        void this.store.putSong(record);
      }
      if (!this.player) {
        this.status = { kind: "error", error: "decode", title: record.title };
        this.emit("status");
        return;
      }
      this.listen(this.player);
      const engine = demo ? LEGACY_VERSION : this.engine;
      const best = await this.store.analysis(id, engine);
      const newer = !best && engine !== LEGACY_VERSION;
      const rough = newer ? await this.store.analysis(id, engine + ROUGH) : void 0;
      const older = newer ? await this.store.analysis(id, LEGACY_VERSION) : void 0;
      if (token !== this.token) return;
      let base = best ?? (usable(rough) ? rough : void 0) ?? older;
      if (!isEmptyFixes(fixes) && meta.an && meta.an !== base?.version) {
        let his = [rough, older].find((a) => a?.version === meta.an) ?? await this.store.analysis(id, meta.an);
        if (token !== this.token) return;
        if (!his && meta.an === LEGACY_VERSION && buffer && !demo) {
          this.status = { kind: "analysing", stage: "listen", fraction: 0 };
          this.emit("status");
          try {
            his = (await this.runAnalysis(buffer, token, false, {}, true)).analysis;
          } catch (err) {
            console.warn(err);
          }
          if (token !== this.token) return;
          if (his) await this.store.putAnalysis(id, LEGACY_VERSION, his);
        }
        if (his && !(best && his.version.endsWith(ROUGH))) base = his;
      }
      const shown = base ?? emptyAnalysis(record.duration);
      const from = meta.an && meta.ref ? { an: meta.an, ref: meta.ref } : void 0;
      if (from && shown.beats.length && from.an !== shown.version && !isEmptyFixes(fixes)) fixes = adopt(fixes, from.ref, shown);
      this.song = {
        record,
        analysis: shown,
        fixes,
        map: applyFixes(shown, fixes),
        history: new History(),
        ...from ? { from } : {},
        ...best ? { best, offerSeen: meta.offerSeen === best.version } : {}
      };
      const before = meta.before;
      if (before) {
        const on = before.an === shown.version ? shown : await this.store.analysis(id, before.an) ?? void 0;
        if (token !== this.token) return;
        this.song.history.push(on || !shown.beats.length ? before.fixes : adopt(before.fixes, before.ref, shown), on ?? shown);
      }
      if (this.player instanceof BufferPlayer) this.player.setOnsets(protectedOnsets(shown.onsets, this.player.sampleRate));
      this.applyPlayerSettings();
      this.emit("map");
      if (!from && shown.beats.length && !isEmptyFixes(fixes)) {
        const ref = refOf(shown, fixes);
        this.song.from = { an: shown.version, ref };
        await this.store.changeMeta(id, (m) => ({ ...m, an: shown.version, ref }));
        if (token !== this.token) return;
      } else if (best && shown === best && from?.an.endsWith(ROUGH) && !isEmptyFixes(fixes)) this.saveFixes("renumbered");
      this.restore(record, resume);
      const deadly = !demo && !best && await running.died(this.engine) >= 2;
      if (token !== this.token) return;
      if (deadly) this.song.trouble = { kind: this.song.analysis.version.endsWith(ROUGH) ? "rough" : "old", why: "crashed" };
      const search2 = !!buffer && !best && !(this.song.map.found && (this.unsupported || deadly));
      if (this.unsupported && this.song.map.found && !best) this.song.trouble = { kind: "old", why: "unsupported" };
      if (!buffer) {
        this.status = { kind: "error", error: "analysis", title: record.title };
        this.notice("basicSound");
      } else this.status = search2 ? { kind: "analysing", stage: "listen", fraction: 0 } : { kind: "ready" };
      this.emit("song");
      this.emit("status");
      if (search2) {
        const first = !this.song.map.found;
        const found = await this.search(buffer, token, record, resume, deadly);
        if (found && !demo && first && found.analysis.version !== "none" && !found.fallback) this.notice("beatGuess");
      }
    }
    /** Run the engine on the open song and put what it finds in place. */
    async search(buffer, token, record, resume, gently = false) {
      const demo = record.id === DEMO_ID;
      if (!demo && !gently) {
        if (await running.died(this.engine)) this.oneWorker = true;
        await running.start(this.engine);
        if (token !== this.token) {
          running.left();
          return null;
        }
      }
      try {
        let outcome = await this.runAnalysis(buffer, token, demo, {
          quick: (a) => {
            if (token === this.token && !demo) this.useQuick(a, record, resume);
          }
        }, gently);
        if (gently) outcome = { ...outcome, fallback: { kind: "old", why: "crashed" } };
        if (token !== this.token) return null;
        if (!demo && !gently) running.done();
        const had = !!this.song?.map.found;
        await this.take(outcome, token, demo);
        if (token !== this.token) return null;
        this.status = { kind: "ready" };
        if (!had) this.restore(record, resume);
        this.emit("status");
        return outcome;
      } catch (err) {
        if (token !== this.token) return null;
        if (!demo) running.done();
        console.warn(err);
        this.status = { kind: "error", error: "analysis", title: record.title };
        if (!this.song?.analysis.peaks.low.length) this.useAnalysis(emptyAnalysis(buffer.duration, buffer.getChannelData(0), buffer.sampleRate));
        this.emit("status");
        return null;
      }
    }
    /** The first grid of a search: used only where there is nothing better on screen. */
    useQuick(a, record, resume) {
      const s = this.song;
      if (!s || !usable(a)) return;
      if (a.version.endsWith(ROUGH)) void this.store.putAnalysis(record.id, this.engine + ROUGH, a);
      const rough = s.analysis.version.endsWith(ROUGH) && isEmptyFixes(s.fixes);
      if (s.map.found && !s.provisional && !rough) return;
      const first = !s.map.found;
      this.useAnalysis(a);
      s.provisional = true;
      if (first) this.restore(record, resume);
    }
    /** The end of a search. A grid he has corrected is never replaced without asking. */
    async take(out, token, demo) {
      const s = this.song;
      if (!s) return;
      const a = out.analysis;
      const { id } = s.record;
      const provisional = !!s.provisional;
      s.provisional = false;
      delete s.trouble;
      if (out.fallback) {
        s.trouble = out.fallback;
        if (out.fallback.why === "unsupported") this.unsupported = true;
        else if (out.fallback.why !== "load") this.oneWorker = true;
        if (out.fallback.kind === "rough") await this.store.putAnalysis(id, this.engine + ROUGH, a);
        else if (!await this.store.analysis(id, LEGACY_VERSION)) await this.store.putAnalysis(id, LEGACY_VERSION, a);
        if (token !== this.token) return;
        if (!s.map.found || provisional) this.useAnalysis(a);
        return;
      }
      await this.store.putAnalysis(id, demo ? LEGACY_VERSION : this.engine, a);
      if (token !== this.token) return;
      s.best = a;
      if (s.home && s.home.an === a.version && s.home.edits === this.edits && s.analysis.version !== a.version) {
        const fixes = s.home.fixes;
        delete s.home;
        s.history = new History();
        this.show(a, fixes);
        this.saveFixes("shared");
        return;
      }
      if (!s.map.found || provisional || isEmptyFixes(s.fixes) || s.analysis.version === a.version || s.analysis.version.endsWith(ROUGH)) {
        if (usable(a) || !s.map.found) this.useAnalysis(a);
      } else s.offerSeen = false;
    }
    /** The newer detection that waits for his choice, if there is one. */
    get offer() {
      const s = this.song;
      return s && usable(s.best) && s.best.version !== s.analysis.version ? s.best : null;
    }
    /**
     * His choice: the new detection in place of his grid. Pins and tempo changes
     * belong to the old grid and go; part names and the time signature stay. Undo
     * brings everything back.
     */
    useNewer() {
      const s = this.song;
      const next = this.offer;
      if (!s || !next) return;
      const old = s.fixes;
      const out = emptyFixes();
      if (old.bpb !== void 0 && old.bpb !== mainMeter(next)) out.bpb = old.bpb;
      if (old.sections) {
        const parts = { factor: 1, anchors: [], sections: old.sections };
        const moved = adopt(parts, { period: 0, secs: refOf(s.analysis, old).secs }, next);
        if (moved.sections) out.sections = moved.sections;
      }
      this.setFixes(out, true, false, true, next);
      this.notice("newUsed");
    }
    dismissOffer() {
      const s = this.song;
      if (!s?.best) return;
      s.offerSeen = true;
      const version = s.best.version;
      void this.store.changeMeta(s.record.id, (m) => ({ ...m, offerSeen: version }));
      this.emit("status");
    }
    dismissTrouble() {
      if (this.song) delete this.song.trouble;
      this.emit("status");
    }
    listen(player) {
      player.on((e) => {
        if (e === "error") this.notice("playBlocked");
        if (e === "stopped") this.notice("soundStopped");
        if (e === "loop") this.emit("pass");
        this.emit("state");
        if (e === "ended" || e === "state") this.persist();
      });
    }
    async makePlayer(buffer, blob, duration) {
      if (buffer && !this.prefs.basicSound) return new BufferPlayer(this.context(), buffer, [], this.renderer);
      const source = blob ?? (buffer ? wavBlob(buffer) : null);
      if (!source) return null;
      const player = new MediaPlayer(this.context(), source, duration);
      if (!buffer) {
        const probe = new Audio(URL.createObjectURL(source));
        const length = await new Promise((resolve) => {
          probe.onloadedmetadata = () => resolve(probe.duration);
          probe.onerror = () => resolve(0);
          setTimeout(() => resolve(0), 4e3);
        });
        URL.revokeObjectURL(probe.src);
        if (!Number.isFinite(length) || length <= 0) {
          player.destroy();
          return null;
        }
        player.destroy();
        return new MediaPlayer(this.context(), source, length);
      }
      return player;
    }
    mono(buffer, token) {
      return (async () => {
        const n = buffer.length;
        const mono = new Float32Array(n);
        const part = new Float32Array(1 << 18);
        for (let c = 0; c < buffer.numberOfChannels; c++)
          for (let at = 0; at < n; at += part.length) {
            buffer.copyFromChannel(part, c, at);
            const len = Math.min(part.length, n - at);
            for (let i = 0; i < len; i++) mono[at + i] = mono[at + i] + part[i] / buffer.numberOfChannels;
            await yieldToPage();
            if (token !== this.token) throw new AnalysisError("cancelled", "cancelled");
          }
        return mono;
      })();
    }
    async runAnalysis(buffer, token, demo, handlers = {}, legacy = false) {
      const run2 = async (old) => {
        const mono = await this.mono(buffer, token);
        this.job?.cancel();
        const job = analyze(mono, buffer.sampleRate, {
          progress: (stage, fraction) => {
            if (token !== this.token) return;
            this.status = { kind: "analysing", stage, fraction };
            this.emit("status");
          },
          ...handlers.quick ? { quick: handlers.quick } : {}
        }, {
          legacy: old,
          stallMs: this.stallMs,
          helper: !old && !this.oneWorker && roomForHelper(buffer.duration)
        });
        this.job = job;
        try {
          return await job.done;
        } finally {
          if (this.job === job) this.job = null;
        }
      };
      if (demo) {
        const result = await run2(true);
        const facts = demoFacts(buffer.duration);
        return { analysis: { ...result.analysis, version: LEGACY_VERSION, ...facts, beatConf: facts.beats.map(() => 1) } };
      }
      try {
        return await run2(legacy);
      } catch (err) {
        const why = err instanceof AnalysisError ? err.why : "failed";
        if (legacy || why === "cancelled" || token !== this.token) throw err;
        console.warn(err);
        this.oneWorker = true;
        return { analysis: (await run2(true)).analysis, fallback: { kind: "old", why } };
      }
    }
    /**
     * Take a new analysis: the first one, a better second pass, or a re-run.
     * Fixes and the loop are kept at the same moments of the song, and playback
     * carries on.
     */
    useAnalysis(a) {
      const s = this.song;
      if (!s) return;
      const old = s.analysis;
      const renumber = a.beats.length > 1 && old.beats.length > 1 && !sameGrid(old, a);
      let fixes = s.fixes;
      let changed = false;
      if (renumber) {
        s.history.renumber(old, a, (f) => rebase(f, old, a));
        if (!isEmptyFixes(fixes)) {
          fixes = rebase(fixes, old, a);
          changed = true;
        }
      } else if (old.beats.length < 2 && a.beats.length > 1 && s.from && s.from.an !== a.version && !isEmptyFixes(fixes)) {
        fixes = adopt(fixes, s.from.ref, a);
        changed = true;
      }
      this.show(a, fixes);
      if (changed || !isEmptyFixes(fixes) && old.version !== a.version && a.beats.length > 1) this.saveFixes("renumbered");
    }
    /** Put a grid and fixes in place. Playing carries on, and the loop keeps its stretch of music. */
    show(a, fixes) {
      const s = this.song;
      if (!s) return;
      const before = s.map;
      const grid = s.analysis !== a && !sameGrid(s.analysis, a);
      const renumbered = grid || fixes.factor !== s.fixes.factor || fixes.period !== s.fixes.period;
      const onsets = s.analysis !== a;
      s.analysis = a;
      s.fixes = fixes;
      s.map = applyFixes(a, fixes);
      if (onsets && this.player instanceof BufferPlayer) this.player.setOnsets(protectedOnsets(a.onsets, this.player.sampleRate));
      this.applyPlayerSettings();
      if (this.loop) {
        if (!s.map.found) this.loop = null;
        else if (renumbered && before.found) this.loop = movedLoop(before, s.map, this.loop);
        this.setPlayerLoop(grid);
      }
      this.emit("map");
    }
    setPlayerLoop(soft = false) {
      if (this.fixing) return;
      const range = this.loop && this.song?.map.found ? loopTimes(this.song.map, this.loop) : null;
      this.player?.setLoop(range, soft);
    }
    /**
     * Save the fixes, with what is needed to read them under another analysis.
     * A correction of the player's (`edit`) gets its version in the same write,
     * so it is still known to need sending after any stall or reload.
     * `before` keeps what a big reset replaced, for Undo on a later visit.
     */
    saveFixes(from, before) {
      const edit = from === "player";
      const s = this.song;
      if (!s) return;
      const { id } = s.record;
      const an = s.analysis.version;
      const fixes = s.fixes;
      const ref = refOf(s.analysis, fixes);
      s.from = { an, ref };
      const share = edit && id !== DEMO_ID && s.analysis.beats.length > 0;
      const old = before ? { fixes: before.fixes, an: before.on.version, ref: refOf(before.on, before.fixes) } : void 0;
      void this.store.saveFixes(id, fixes, (m) => {
        const next = { ...m, an, ref };
        if (share) Object.assign(next, { version: nextVersion(m.version ?? null, fixes, ref, an), dirty: true });
        if (old) next.before = old;
        else if (from !== "renumbered") delete next.before;
        return next;
      }).then((saved) => {
        if (!saved && edit) this.notice("fixNotSaved");
        if (share) this.emit("edit");
      });
    }
    restore(record, resume) {
      const s = this.song;
      const p = this.player;
      if (!s || !p) return;
      p.setRate(this.speed / 100);
      if (!s.map.found) return;
      const L = record.loop;
      if (L?.by === "beat") {
        if (L.at && L.an !== s.analysis.version) this.setLoop({ from: nearestBeat(s.map, L.at[0]), to: beatEdge(s.map, L.at[1]) });
        else if (L.to <= endBeat(s.map)) this.setLoop({ from: L.from, to: L.to });
      }
      if (resume && !p.playing && record.lastPos > 3 && record.lastPos < record.duration - 3) {
        p.seek(record.lastPos);
        this.notice("continuing");
      }
    }
    /* ---------- Settings ---------- */
    applyPlayerSettings() {
      const p = this.player;
      const s = this.song;
      if (!p || !s) return;
      const f = this.prefs;
      const { click, ...over } = this.override ?? {};
      p.setOptions({ countIn: f.countIn, countEvery: f.countEvery, leadIn: f.leadIn, repeat: f.repeat, ...over });
      p.setClick({ on: click ?? f.click, sub: f.sub, offset: f.offset / 1e3, silentEvery: f.silentEvery, cue: f.fillCue }, f.accent, f.volume);
      p.setMap(s.map);
    }
    setOverride(o) {
      this.override = o;
      this.applyPlayerSettings();
    }
    /**
     * While fixing the beat the click is on, loops repeat and start at once, and
     * the player's own loop is not played. None of it is saved as his choice, so
     * closing the page in the middle changes nothing.
     */
    setFixing(on, click = true) {
      if (on !== this.fixing) {
        this.fixing = on;
        if (on) {
          this.emit("loop");
          this.player?.setLoop(null);
        }
      }
      this.setOverride(on ? { repeat: true, countIn: 0, click } : null);
      if (!on) {
        this.setPlayerLoop();
        this.emit("loop");
      }
    }
    setPrefs(change) {
      const basic = this.prefs.basicSound;
      Object.assign(this.prefs, change);
      savePrefs(this.prefs);
      this.applyPlayerSettings();
      this.emit("prefs");
      if (basic !== this.prefs.basicSound && this.song) void this.open(this.song.record.id, true);
    }
    setSpeed(pct, atWrap = false) {
      this.speed = Math.max(50, Math.min(125, Math.round(pct)));
      this.player?.setRate(this.speed / 100, atWrap);
      this.emit("state");
      this.persist();
    }
    /* ---------- Transport ---------- */
    async togglePlay() {
      const p = this.player;
      if (!p) return;
      if (p.playing) {
        p.pause();
        this.persistNow();
        return;
      }
      const ctx = this.context();
      if (ctx.state !== "running") {
        await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 1500))]);
        if (ctx.state !== "running") {
          this.notice("playBlocked");
          return;
        }
      }
      await p.play();
      this.emit("state");
    }
    seek(t2) {
      this.player?.seek(t2);
      this.persist();
    }
    setLoop(loop) {
      const s = this.song;
      this.loop = loop && s?.map.found ? loop : null;
      this.setPlayerLoop();
      this.emit("loop");
      this.persist();
    }
    /** Version 1's rule: tap a part to loop it, a neighbour to add it, an end to take it off. */
    tapPart(i) {
      const s = this.song;
      if (!s) return;
      const parts = s.map.sections;
      const part = parts[i];
      if (!part) return;
      const range = this.loopParts();
      if (!range) return this.setLoop({ from: part.startBeat, to: part.endBeat });
      const [lo, hi] = range;
      let next;
      if (i === lo && i === hi) next = null;
      else if (i === lo) next = [lo + 1, hi];
      else if (i === hi) next = [lo, hi - 1];
      else if (i === lo - 1) next = [i, hi];
      else if (i === hi + 1) next = [lo, i];
      else next = [i, i];
      this.setLoop(next ? { from: parts[next[0]].startBeat, to: parts[next[1]].endBeat } : null);
    }
    /** The first and last part inside the loop, when the loop is made of whole parts. */
    loopParts() {
      const s = this.song;
      const L = this.loop;
      if (!s || !L) return null;
      const lo = s.map.sections.findIndex((p) => p.startBeat === L.from);
      const hi = s.map.sections.findIndex((p) => p.endBeat === L.to);
      return lo >= 0 && hi >= lo ? [lo, hi] : null;
    }
    toggleLoop() {
      const s = this.song;
      if (!s || !this.player) return;
      if (this.loop) return this.setLoop(null);
      const i = sectionIndexAt(s.map, Math.max(s.map.first, nearestBeat(s.map, this.player.state().t + 0.05)));
      const part = s.map.sections[i];
      if (part) this.setLoop({ from: part.startBeat, to: part.endBeat });
    }
    /* ---------- Corrections ---------- */
    /**
     * Replace the fixes. `remember` puts the old ones on the undo stack;
     * `shared` is a correction arriving from another device, not one to send.
     * Undo never reaches back past one of those, or it would take it away
     * without a word; "bring back my fix" is the way to get one's own.
     */
    setFixes(fixes, remember = true, shared = false, keepUndo = false, on) {
      const s = this.song;
      if (!s) return;
      if (shared) s.history = new History();
      else if (remember) s.history.push(s.fixes, s.analysis);
      const replaced = { fixes: s.fixes, on: s.analysis };
      if (!shared) this.edits++;
      this.show(on ?? s.analysis, fixes);
      this.saveFixes(shared ? "shared" : "player", keepUndo ? replaced : void 0);
    }
    /**
     * Corrections from another device. Where they were made on a grid this device
     * has, they are shown on it; otherwise they are carried over by their times.
     */
    async showShared(v) {
      const s = this.song;
      if (!s) return;
      const edits = this.edits;
      const cleared = isEmptyFixes(v.fixes);
      let on = s.analysis;
      if (cleared && usable(s.best)) on = s.best;
      else if (!cleared && v.an !== on.version) {
        let theirs = v.an === s.best?.version ? s.best : await this.store.analysis(s.record.id, v.an);
        if (!theirs && v.an === LEGACY_VERSION) theirs = await this.legacyGrid(s.record.id);
        if (usable(theirs) && theirs.version === v.an) on = theirs;
      }
      if (this.song !== s || this.edits !== edits) return;
      const fixes = cleared || v.an === on.version ? v.fixes : adopt(v.fixes, v.ref, on);
      if (!cleared && v.an !== on.version) s.home = { an: v.an, fixes: v.fixes, edits };
      else delete s.home;
      if (!cleared) s.provisional = false;
      if (on !== s.analysis || stable(fixes) !== stable(s.fixes)) this.setFixes(fixes, false, true, false, on);
    }
    /** Version 1's detection of the open song, beside whatever search is running. */
    async legacyGrid(id) {
      const buffer = this.buffer;
      if (!buffer || this.song?.record.id !== id) return void 0;
      try {
        const mono = await this.mono(buffer, this.token);
        const { analysis } = await analyze(mono, buffer.sampleRate, {}, { legacy: true }).done;
        await this.store.putAnalysis(id, LEGACY_VERSION, analysis);
        return analysis;
      } catch (err) {
        console.warn(err);
        return void 0;
      }
    }
    undo() {
      const s = this.song;
      const on = s?.history.lastOn;
      const prev = s?.history.undo();
      if (!s || !prev) return false;
      this.setFixes(prev, false, false, false, on && on.version !== s.analysis.version ? on : void 0);
      return true;
    }
    /** Forget the corrected beat. Part names and the time signature are not about the beat, so they stay. */
    backToDetected() {
      const s = this.song;
      if (!s) return;
      if (this.offer) return this.useNewer();
      const out = emptyFixes();
      if (s.fixes.bpb !== void 0) out.bpb = s.fixes.bpb;
      if (s.fixes.sections) out.sections = movedSections(s.analysis, s.map, out);
      this.setFixes(out, true, false, true);
    }
    mergePart(i) {
      const s = this.song;
      if (!s) return;
      const next = mergeSection(s.map, s.fixes, i);
      if (next) this.setFixes(next);
    }
    /** Forget the cached analysis and run it again. The player's fixes stay. */
    async detectAgain() {
      const s = this.song;
      const buffer = this.buffer;
      if (!s || !buffer) return;
      running.reset();
      const token = ++this.token;
      this.job?.cancel();
      delete s.trouble;
      s.provisional = false;
      this.unsupported = false;
      this.status = { kind: "analysing", stage: "listen", fraction: 0 };
      this.emit("status");
      await this.search(buffer, token, s.record, false);
    }
    /** Test hook: swap in a hand-made analysis. */
    overrideAnalysis(change) {
      if (this.song) this.useAnalysis({ ...this.song.analysis, ...change });
    }
    beatTime(n) {
      return this.song ? timeOfBeat(this.song.map, n) : 0;
    }
    /* ---------- The song list ---------- */
    /**
     * `from`: the Drive file it was fetched from. `known`: the song another
     * device asked for; its names are used if this is that very file. Returns
     * the id of the song opened.
     */
    async addFiles(files, { from, known: known2 } = {}) {
      let first = null;
      for (const file of files) {
        if (!isAudio(file)) {
          this.notice("notAudio");
          continue;
        }
        try {
          const bytes = await file.arrayBuffer();
          const id = await songId(file);
          await yieldToPage();
          const tags = readTags(bytes);
          const named = fromFileName(file.name);
          const old = await this.store.song(id);
          if (!old && !await this.playable(id, file, !first)) {
            this.notice("badAudio");
            continue;
          }
          const same = known2?.id === id ? known2 : void 0;
          const record = old ? { ...old, added: Date.now() } : {
            id,
            title: same?.title || tags.title || named.title,
            artist: same ? same.artist : tags.artist || named.artist,
            ext: (file.name.split(".").pop() || "").toUpperCase(),
            size: file.size,
            added: Date.now(),
            duration: 0,
            lastPos: 0,
            speed: 100,
            loop: null,
            ...tags.cover ? { cover: tags.cover } : {}
          };
          if (from) record.drive = from;
          const kept = await this.store.putAudio(id, file.slice(0, file.size, file.type || "audio/mpeg"));
          await this.store.putSong(record);
          if (!kept) this.notice("notSaved");
          first ??= id;
        } catch (err) {
          console.warn(err);
          this.notice("addFailed");
        }
      }
      await this.refreshList();
      this.emit("list");
      if (first) {
        void navigator.storage?.persist?.().catch(() => false);
        await this.open(first, true);
      }
      return first;
    }
    /** Can this device play the file, decoded or at least through an <audio> element? */
    async playable(id, file, keep) {
      try {
        const buffer = await this.context().decodeAudioData(await file.arrayBuffer());
        if (keep) this.checked = { id, buffer };
        return true;
      } catch {
        const url = URL.createObjectURL(file);
        const probe = new Audio();
        const length = await new Promise((resolve) => {
          probe.onloadedmetadata = () => resolve(probe.duration);
          probe.onerror = () => resolve(0);
          setTimeout(() => resolve(0), 4e3);
          probe.src = url;
        });
        probe.removeAttribute("src");
        URL.revokeObjectURL(url);
        return Number.isFinite(length) && length > 0;
      }
    }
    async rename(id, title, artist) {
      const current = this.song?.record.id === id ? this.song.record : null;
      const record = current ?? await this.store.song(id);
      if (!record) return;
      record.title = title;
      record.artist = artist;
      await this.store.putSong(record);
      await this.store.changeMeta(id, (m) => ({ ...m, listDirty: true }));
      await this.refreshList();
      this.emit("song");
      this.emit("renamed");
    }
    /* ---------- Drums-off copy ---------- */
    get hasAlt() {
      return !!this.song?.record.alt;
    }
    /** Save a drums-off file for the open song and line it up. */
    async addAlt(file) {
      const s = this.song;
      const buffer = this.buffer;
      if (!s || !buffer || !isAudio(file)) {
        this.notice("altFailed");
        return false;
      }
      try {
        const other = await this.context().decodeAudioData(await file.arrayBuffer());
        if (this.song !== s) return false;
        const { offset, sure } = findOffset(monoOf(buffer), monoOf(other), buffer.sampleRate, other.sampleRate);
        this.setDrumsNow(true);
        this.alt = null;
        const kept = await this.store.putAlt(s.record.id, file.slice(0, file.size, file.type || "audio/mpeg"));
        s.record.alt = { name: file.name, size: file.size, duration: other.duration, offset, sure };
        await this.store.putSong(s.record);
        if (!kept) this.notice("notSaved");
        this.emit("song");
        return true;
      } catch (err) {
        console.warn(err);
        this.notice("altFailed");
        return false;
      }
    }
    async removeAlt() {
      const s = this.song;
      if (!s) return;
      this.setDrumsNow(true);
      this.alt = null;
      delete s.record.alt;
      await this.store.delAlt(s.record.id);
      await this.store.putSong(s.record);
      this.emit("song");
    }
    async setDrums(on) {
      const s = this.song;
      const buffer = this.buffer;
      if (!s?.record.alt || !buffer || on === this.drums) return;
      if (!on && !this.alt) {
        try {
          const blob = await this.store.audio(`${s.record.id}#alt`);
          if (!blob) throw new Error("missing");
          const other = await this.context().decodeAudioData(await blob.arrayBuffer());
          if (this.song !== s) return;
          const out = this.context().createBuffer(buffer.numberOfChannels, buffer.length, buffer.sampleRate);
          const at = Math.round(s.record.alt.offset * buffer.sampleRate);
          for (let c = 0; c < out.numberOfChannels; c++)
            out.copyToChannel(shifted(other.getChannelData(Math.min(c, other.numberOfChannels - 1)), at, buffer.length), c);
          this.alt = out;
        } catch (err) {
          console.warn(err);
          this.notice("altFailed");
          return;
        }
      }
      this.setDrumsNow(on);
    }
    setDrumsNow(on) {
      const buffer = on ? this.buffer : this.alt;
      const p = this.player;
      if (on === this.drums || !buffer || !p) return;
      this.drums = on;
      if (p instanceof BufferPlayer) p.setBuffer(buffer);
      else {
        const { t: t2, playing } = p.state();
        p.destroy();
        const next = new MediaPlayer(this.context(), wavBlob(buffer), buffer.duration);
        this.player = next;
        this.listen(next);
        this.applyPlayerSettings();
        next.setRate(this.speed / 100);
        this.setPlayerLoop();
        next.seek(t2);
        if (playing) void next.play();
      }
      this.emit("state");
    }
    async remove(id) {
      const current = this.song?.record.id === id || this.status.kind === "error" && lastSong.get() === id;
      if (current) {
        ++this.token;
        this.close();
      }
      await this.store.remove(id, [this.engine, this.engine + ROUGH, LEGACY_VERSION]);
      await this.refreshList();
      if (current) await this.open(DEMO_ID);
      else this.emit("song");
      this.emit("list");
    }
    /* ---------- Where we left off ---------- */
    persist() {
      if (this.saveTimer) return;
      this.saveTimer = window.setTimeout(() => this.persistNow(), 1e3);
    }
    persistNow() {
      clearTimeout(this.saveTimer);
      this.saveTimer = 0;
      const s = this.song;
      const p = this.player;
      if (!s || !p) return;
      const r = s.record;
      r.lastPos = p.state().t;
      r.speed = this.speed;
      if (this.loop && s.map.found) {
        const range = loopTimes(s.map, this.loop);
        const { from, to } = this.loop;
        r.loop = { from, to, by: "beat", an: s.analysis.version, at: [range.a, range.b] };
      } else r.loop = null;
      void this.store.putSong(r);
    }
  };

  // src/cloud/caps.ts
  var errorCode = (e) => e && typeof e === "object" && typeof e.code === "string" ? e.code : "";
  var asked = /* @__PURE__ */ new Map();
  function arrival(name) {
    const host = window.claude;
    if (!host?.use) return Promise.resolve(null);
    let p = asked.get(name);
    if (!p) asked.set(name, p = Promise.resolve().then(() => host.use(name)).catch(() => null));
    return p;
  }
  function capability(name, waitMs = 12e3) {
    return Promise.race([arrival(name), new Promise((r) => setTimeout(() => r(null), waitMs))]);
  }
  function timed(p, ms = 1e4) {
    return new Promise((resolve, reject) => {
      const t2 = setTimeout(() => reject({ code: "unavailable" }), ms);
      p.then(
        (v) => (clearTimeout(t2), resolve(v)),
        (e) => (clearTimeout(t2), reject(e))
      );
    });
  }
  var refused = (code) => code === "invalid_argument" || code === "revoked" || code === "not_granted";
  function payloadOf(r) {
    if (r?.payload && typeof r.payload === "object") return r.payload;
    const text3 = typeof r?.payload === "string" ? r.payload : r?.content?.find((c) => c.type === "text")?.text;
    try {
      const v = JSON.parse(text3 ?? "");
      return v && typeof v === "object" ? v : null;
    } catch {
      return null;
    }
  }
  var safeUrl = (u) => typeof u === "string" && /^https:\/\/[^\s"'<>]+$/i.test(u) ? u : "";

  // src/profiles/store.ts
  var ME = "me";
  var PROFILES = "gl2_profiles";
  var PROGRESS = "gl2_progress";
  var held = /* @__PURE__ */ new Map();
  var read = (key) => {
    try {
      return JSON.parse(held.get(key) ?? localStorage.getItem(key) ?? "null");
    } catch {
      return null;
    }
  };
  var write = (key, value) => {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
      held.delete(key);
    } catch {
      held.set(key, JSON.stringify(value));
    }
  };
  var Profiles = class {
    /**
     * `sharing`: he has left sharing on. `maySend`: and has been told what is
     * shared. Without either, everything is still kept here and read from there.
     */
    constructor(sharing = () => true, maySend = () => true) {
      this.sharing = sharing;
      this.maySend = maySend;
    }
    world = "wait";
    id = ME;
    progress = emptyProgress();
    shared = [];
    own = [];
    db = null;
    listeners = [];
    /**
     * What was practised on this visit while the database had not answered, by
     * profile. Should it answer late, this moves over to the shared world, once.
     */
    visit = /* @__PURE__ */ new Map();
    mayJoin = true;
    /** Waiting for the shared history of this profile before adding the visit to it. */
    moving = null;
    pendingName = null;
    ready = false;
    listReady = false;
    readOnly = false;
    writeBad = false;
    late = false;
    dirty = false;
    busy = false;
    timer = 0;
    lateTimer = 0;
    lastPush = 0;
    remote = "";
    unProgress = null;
    unList = null;
    playing = false;
    /** Sending became allowed: what waited goes now. */
    resume() {
      this.changed();
      this.emit();
    }
    on(fn) {
      this.listeners.push(fn);
    }
    emit(e = { type: "change" }) {
      for (const fn of this.listeners) fn(e);
    }
    async start() {
      const db = await capability("db", read("gl2_world") === "d" ? 12e3 : 0);
      this.begin(db);
      if (db) {
        this.mayJoin = false;
        this.visit.clear();
      } else
        void arrival("db").then((late) => {
          if (late) this.join(late);
          else this.mayJoin = false;
        });
      addEventListener("online", () => {
        this.writeBad = false;
        this.changed();
      });
      addEventListener("offline", () => this.emit());
    }
    begin(db) {
      this.db = db;
      this.world = db ? "d" : "l";
      if (db) write("gl2_world", "d");
      this.own = this.cleanList(read(`gl2_list_${this.world}`)).map((p) => ({ ...p, local: true }));
      const who = read(`gl2_who_${this.world}`);
      this.open(typeof who === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(who) ? who : ME);
      const early = this.visit.get("");
      if (early) {
        this.visit.delete("");
        this.visit.set(this.id, early);
        this.addVisit(early);
      }
      if (db) this.watchList();
      this.emit();
    }
    /** Add one visit's practice to the open profile. */
    addVisit(v) {
      const log = { ...this.progress.log };
      for (const [key, d] of Object.entries(v.log)) {
        const day = { ...log[key] ?? { s: 0, l: 0, r: 0, m: 0 } };
        day.s += d.s;
        day.l += d.l;
        day.r = Math.max(day.r, d.r);
        if (day.s >= this.progress.set.goal * 60) day.m = 1;
        log[key] = day;
      }
      this.progress.log = log;
      if (v.set.upd > this.progress.set.upd) this.progress.set = v.set;
      for (const [song, list2] of Object.entries(v.climb))
        for (const best of list2) this.progress.climb = addBest(this.progress.climb, song, best);
      this.save();
      this.changed();
    }
    /** Note something for this visit's record, while it may still have to move. */
    note(change) {
      if (!this.mayJoin) return;
      const key = this.world === "wait" ? "" : this.id;
      let v = this.visit.get(key);
      if (!v) this.visit.set(key, v = emptyProgress());
      change(v);
    }
    /**
     * The database answered after all: go over to the shared world. Not in the
     * middle of playing. Practice under a name goes to the profile of that name;
     * unnamed practice goes to whoever this device practises as when signed in,
     * which is where it would have gone had the answer come in time.
     */
    join(db) {
      if (this.playing) {
        setTimeout(() => this.join(db), 2e3);
        return;
      }
      const from = this.id;
      const named = this.current;
      this.mayJoin = false;
      this.begin(db);
      if (!this.visit.has(from)) return;
      if (from === ME || !named) this.moving = { from, to: this.id };
      else {
        this.moving = { from, to: "" };
        this.pendingName = named;
      }
      this.move();
    }
    /** Do the move once it is safe: the list is known, and the history it adds to. */
    move() {
      const m = this.moving;
      if (!m) return;
      if (!m.to) {
        if (!this.listReady) return;
        const name = this.pendingName;
        let target = this.list.find((p) => p.name.toLowerCase() === name.name.toLowerCase());
        if (!target) {
          this.own.push(target = { ...name, local: true });
          this.saveOwn();
        }
        m.to = target.id;
        this.select(target.id);
      }
      if (this.id !== m.to || this.synced && !this.ready && !this.readOnly) return;
      this.moving = null;
      const v = this.visit.get(m.from);
      this.visit.clear();
      const key = `gl2_p_l_${m.from}`;
      const old = cleanProgress(read(key));
      for (const [day, d] of Object.entries(v.log)) {
        const was = old.log[day];
        if (!was) continue;
        const left = { ...was, s: Math.max(0, was.s - d.s), l: Math.max(0, was.l - d.l) };
        if (left.s < 1 && !left.l) delete old.log[day];
        else old.log[day] = { ...left, m: left.s >= old.set.goal * 60 ? 1 : 0 };
      }
      write(key, old);
      this.addVisit(v);
      this.emit();
    }
    cleanList(v) {
      if (!Array.isArray(v)) return [];
      return v.filter((p) => !!p && /^[A-Za-z0-9_-]{1,40}$/.test(p.id) && !!normName(p.name)).map((p) => ({ id: p.id, name: normName(p.name), created: Number(p.created) || 0 }));
    }
    get list() {
      const all = [...this.shared, ...this.own.filter((o) => !this.shared.some((s) => s.id === o.id))];
      return all.sort((a, b) => a.created - b.created || a.name.localeCompare(b.name));
    }
    get current() {
      return this.list.find((p) => p.id === this.id) ?? (this.id === ME ? null : this.named);
    }
    /** The name remembered for the current profile, for before the list arrives. */
    named = null;
    get synced() {
      return this.world === "d" && this.id !== ME && !this.own.some((p) => p.id === this.id);
    }
    get state() {
      if (this.world === "wait") return "loading";
      if (this.world === "l") return "local";
      if (this.readOnly) return "readonly";
      if (!this.sharing()) return "local";
      if (this.writeBad || navigator.onLine === false) return "offline";
      if (this.listReady && (!this.synced || this.ready)) return this.synced ? "synced" : "local";
      return this.late ? "offline" : "loading";
    }
    /* ---------- Local copy ---------- */
    key(id = this.id) {
      return `gl2_p_${this.world}_${id}`;
    }
    load(id) {
      return cleanProgress(read(this.key(id)));
    }
    save() {
      this.progress = prune(this.progress);
      write(this.key(), this.progress);
    }
    open(id) {
      this.stopSync();
      this.id = id;
      const name = read(`gl2_name_${this.world}`);
      this.named = name?.id === id && normName(name.name) ? { id, name: normName(name.name), created: 0 } : null;
      this.progress = this.load(id);
      write(`gl2_who_${this.world}`, id);
      this.watchProgress();
      this.emit();
    }
    /* ---------- Practice ---------- */
    tick(seconds, pct) {
      this.count(seconds, 0, pct);
    }
    loopDone() {
      this.count(0, 1, 0);
    }
    count(seconds, loops, pct) {
      this.note((v) => {
        const d = v.log[dayKey()] ??= { s: 0, l: 0, r: 0, m: 0 };
        d.s += seconds;
        d.l += loops;
        d.r = Math.max(d.r, Math.round(pct));
      });
      if (this.world === "wait") return;
      const key = dayKey();
      const day = { ...this.progress.log[key] ?? { s: 0, l: 0, r: 0, m: 0 } };
      day.s += seconds;
      day.l += loops;
      day.r = Math.max(day.r, Math.round(pct));
      const met = !day.m && day.s >= this.progress.set.goal * 60;
      if (met) day.m = 1;
      this.progress.log = { ...this.progress.log, [key]: day };
      this.save();
      this.changed();
      if (met) this.emit({ type: "goal", streak: streak(this.progress.log), goal: this.progress.set.goal });
    }
    setSettings(change) {
      this.progress.set = { ...this.progress.set, ...change, upd: Date.now() };
      this.note((v) => v.set = this.progress.set);
      const day = this.progress.log[dayKey()];
      if (day) day.m = day.s >= this.progress.set.goal * 60 ? 1 : 0;
      this.save();
      this.changed();
      this.emit();
    }
    addBest(song, best) {
      this.progress.climb = addBest(this.progress.climb, song, best);
      this.note((v) => v.climb = addBest(v.climb, song, best));
      this.save();
      this.changed();
      this.emit();
    }
    bests(song) {
      return this.progress.climb[song] ?? [];
    }
    /* ---------- Profiles ---------- */
    select(id) {
      if (id === this.id) return;
      void this.flush();
      const p = this.list.find((x) => x.id === id);
      if (p) write(`gl2_name_${this.world}`, { id, name: p.name });
      this.open(p ? id : ME);
    }
    taken(name, except = "") {
      const n = normName(name).toLowerCase();
      return this.list.some((p) => p.id !== except && p.name.toLowerCase() === n);
    }
    /** Practice saved before a name was chosen. */
    get unnamedPractice() {
      return this.id !== ME && Object.keys(this.load(ME).log).length > 0;
    }
    /** Move the unnamed practice into the current profile. */
    takeUnnamed() {
      if (this.id === ME) return;
      this.progress = mergeProgress(this.progress, this.load(ME));
      write(this.key(ME), null);
      this.save();
      this.changed();
      this.emit();
    }
    /** Adds a profile and switches to it. Returns an error key, or ''. */
    async add(raw) {
      const name = normName(raw);
      if (!name) return "nameEmpty";
      if (this.taken(name)) return "nameTaken";
      const profile = { id: newId(), name, created: Date.now() };
      let local = this.world !== "d" || this.readOnly || !this.maySend();
      if (!local) {
        try {
          await timed(this.db.doc(`${PROFILES}/${profile.id}`).set({ name, created: profile.created }));
          if (!this.shared.some((p) => p.id === profile.id)) this.shared.push(profile);
        } catch (e) {
          if (!refused(errorCode(e))) return "saveFailed";
          this.readOnly = true;
          local = true;
        }
      }
      if (local) {
        this.own.push({ ...profile, local: true });
        this.saveOwn();
      }
      const first = this.world === "l" && this.id === ME && this.list.length === 1;
      this.select(profile.id);
      if (first) this.takeUnnamed();
      this.emit();
      return "";
    }
    saveOwn() {
      write(`gl2_list_${this.world}`, this.own.map(({ id, name, created }) => ({ id, name, created })));
    }
    async rename(id, raw) {
      const name = normName(raw);
      if (!name) return "nameEmpty";
      if (this.taken(name, id)) return "nameTaken";
      const own = this.own.find((p) => p.id === id);
      const shared = this.shared.find((p) => p.id === id);
      if (own) {
        own.name = name;
        this.saveOwn();
      } else if (shared) {
        if (!this.maySend()) return "sharingOff";
        try {
          await timed(this.db.doc(`${PROFILES}/${id}`).set({ name, created: shared.created }));
          shared.name = name;
        } catch (e) {
          return refused(errorCode(e)) ? "viewOnly" : "saveFailed";
        }
      }
      if (id === this.id) write(`gl2_name_${this.world}`, { id, name });
      this.emit();
      return "";
    }
    /** Deletes a profile and its history. For a shared one: for everyone. */
    async remove(id) {
      if (this.world === "d" && !this.own.some((p) => p.id === id) && !this.maySend()) return "sharingOff";
      const current = id === this.id;
      if (current) this.stopSync();
      if (!this.own.some((p) => p.id === id) && this.world === "d") {
        try {
          await timed(this.db.doc(`${PROFILES}/${id}`).delete());
        } catch (e) {
          if (current) this.watchProgress();
          return refused(errorCode(e)) ? "viewOnly" : "saveFailed";
        }
        await timed(this.db.doc(`${PROGRESS}/${id}`).delete()).catch((e) => console.warn(e));
        this.shared = this.shared.filter((p) => p.id !== id);
      }
      this.own = this.own.filter((p) => p.id !== id);
      this.saveOwn();
      write(this.key(id), null);
      if (current) this.open(ME);
      this.emit();
      return "";
    }
    /** Merge an imported history into the profile of that name, making it if needed. */
    async importProgress(name, progress) {
      const wanted = normName(name);
      if (wanted && this.current?.name.toLowerCase() !== wanted.toLowerCase()) {
        const found = this.list.find((p) => p.name.toLowerCase() === wanted.toLowerCase());
        if (found) this.select(found.id);
        else if (await this.add(wanted)) return null;
      }
      this.progress = mergeProgress(this.progress, progress);
      this.save();
      this.changed();
      this.emit();
      return this.current?.name ?? "";
    }
    /* ---------- Keeping the shared copy up to date ---------- */
    watchList() {
      this.lateTimer = window.setTimeout(() => {
        if (!this.listReady || this.synced && !this.ready) {
          this.late = true;
          this.emit();
        }
      }, 1e4);
      this.unList = this.db.collection(PROFILES).onSnapshot(
        (snap) => {
          this.shared = this.cleanList(snap.docs.map((d) => ({ ...d.data(), id: d.id })));
          if (!snap.metadata.fromCache) {
            this.listReady = true;
            this.late = false;
            const gone = this.id !== ME && !this.list.some((p) => p.id === this.id);
            if (gone) this.open(ME);
            this.move();
          }
          const mine = this.shared.find((p) => p.id === this.id);
          if (mine) write(`gl2_name_${this.world}`, { id: mine.id, name: mine.name });
          this.emit();
        },
        (e) => this.failed(e)
      );
    }
    watchProgress() {
      if (!this.db || !this.synced) return;
      const id = this.id;
      this.unProgress = this.db.doc(`${PROGRESS}/${id}`).onSnapshot(
        (snap) => {
          if (this.id !== id) return;
          const theirs = snap.exists ? cleanProgress(snap.data()) : null;
          if (theirs) {
            this.progress = mergeProgress(this.progress, theirs);
            this.save();
          }
          if (!snap.metadata.fromCache) {
            this.ready = true;
            this.late = false;
            this.remote = theirs ? stable(theirs) : "";
            this.changed();
            this.move();
          }
          this.emit();
        },
        (e) => this.failed(e)
      );
    }
    stopSync() {
      this.unProgress?.();
      this.unProgress = null;
      clearTimeout(this.timer);
      this.timer = 0;
      this.ready = false;
      this.dirty = false;
      this.remote = "";
    }
    failed(e) {
      if (refused(errorCode(e))) this.readOnly = true;
      else this.writeBad = true;
      this.emit();
    }
    changed() {
      this.dirty = true;
      if (!this.db || !this.synced || !this.ready || this.readOnly || this.timer || !this.maySend()) return;
      const wait = this.writeBad ? 2e4 : this.playing ? Math.max(1500, 3e4 - (Date.now() - this.lastPush)) : 1500;
      this.timer = window.setTimeout(() => {
        this.timer = 0;
        void this.push();
      }, wait);
    }
    /** Write now, for when the page is being left. */
    flush() {
      clearTimeout(this.timer);
      this.timer = 0;
      return this.push();
    }
    async push() {
      if (!this.db || !this.synced || !this.ready || this.readOnly || this.busy || !this.dirty || !this.maySend()) return;
      const id = this.id;
      const { extra, ...rest } = this.progress;
      const data = { ...extra, ...rest };
      const sig = stable(cleanProgress(data));
      if (sig === this.remote) {
        this.dirty = false;
        return;
      }
      this.busy = true;
      this.dirty = false;
      try {
        await timed(this.db.doc(`${PROGRESS}/${id}`).set(data));
        if (this.id === id) {
          this.remote = sig;
          this.lastPush = Date.now();
          this.writeBad = false;
        }
      } catch (e) {
        if (this.id === id) {
          this.dirty = true;
          this.failed(e);
        }
      }
      this.busy = false;
      this.emit();
      if (this.dirty) this.changed();
    }
    destroy() {
      this.stopSync();
      this.unList?.();
      clearTimeout(this.lateTimer);
    }
  };

  // src/shared/songlist.ts
  var ROWS = "gl2_songs";
  var text2 = (v, n = 200) => typeof v === "string" ? v.slice(0, n) : "";
  var num2 = (v, hi) => typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(hi, v)) : 0;
  function readRow(d) {
    const o = d.data();
    if (!o || !/^[a-f0-9]{32}$/.test(d.id)) return null;
    const drive = typeof o.drive === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(o.drive) ? o.drive : "";
    return {
      id: d.id,
      title: text2(o.title) || "?",
      artist: text2(o.artist),
      ext: text2(o.ext, 8),
      size: num2(o.size, 1e10),
      duration: num2(o.duration, 36e3),
      added: num2(o.added, 4e15),
      upd: num2(o.upd, 4e15),
      ...drive ? { drive, driveName: text2(o.driveName) } : {},
      deleted: o.deleted === true
    };
  }
  var SongList = class {
    constructor(session, store, maySend, changed) {
      this.session = session;
      this.store = store;
      this.maySend = maySend;
      this.changed = changed;
      session.on((change) => {
        if (change === "list" || change === "status" || change === "renamed") void this.publish();
      });
    }
    rows = /* @__PURE__ */ new Map();
    db = null;
    loaded = false;
    readOnly = false;
    running = null;
    again = false;
    /** When a song was taken off this device, so the list does not bring it back. */
    removed = /* @__PURE__ */ new Map();
    async start() {
      for (const id of await this.store.metaKeys()) {
        const { removed } = await this.store.meta(id);
        if (removed) this.removed.set(id, removed);
      }
      this.db = await arrival("db");
      if (!this.db) return;
      this.db.collection(ROWS).onSnapshot(
        (snap) => {
          const next = /* @__PURE__ */ new Map();
          for (const d of snap.docs) {
            const row = readRow(d);
            if (row) next.set(row.id, row);
          }
          this.rows = next;
          if (!snap.metadata.fromCache) this.loaded = true;
          this.changed();
          void this.publish();
        },
        (e) => {
          if (refused(errorCode(e))) this.readOnly = true;
        }
      );
    }
    /** Songs another device knows that are not on this one. */
    elsewhere() {
      const here = new Set(this.session.songs.map((s) => s.id));
      return [...this.rows.values()].filter((r) => !r.deleted && !here.has(r.id) && !((this.removed.get(r.id) ?? 0) >= r.upd)).sort((a, b) => b.added - a.added);
    }
    /** Is the song on the shared list, or about to be? */
    get sharing() {
      return !!this.db && !this.readOnly && this.maySend();
    }
    /** Taken off this device by him: off the list too. */
    async remove(id) {
      const at = Date.now();
      this.removed.set(id, at);
      await this.store.changeMeta(id, (m) => ({ ...m, removed: at }));
      this.changed();
      await this.publish();
    }
    /** Write what the list lacks. Only once it has been read for real. */
    publish() {
      if (this.running) {
        this.again = true;
        return this.running;
      }
      this.running = (async () => {
        do {
          this.again = false;
          await this.write();
        } while (this.again);
      })().finally(() => this.running = null);
      return this.running;
    }
    async write() {
      if (!this.db || !this.loaded || !this.sharing) return;
      try {
        for (const song of this.session.songs) {
          if (song.id === DEMO_ID || !/^[a-f0-9]{32}$/.test(song.id) || song.broken) continue;
          const row = this.rows.get(song.id);
          const meta = await this.store.meta(song.id);
          const missing = !row || row.deleted && song.added > row.upd;
          const learned = !!row && !row.deleted && !!song.drive && row.drive !== song.drive.id;
          if (!missing && !learned && !(meta.listDirty && !row.deleted)) continue;
          await this.put(song.id, {
            title: song.title,
            artist: song.artist,
            ext: song.ext,
            size: song.size,
            duration: song.duration,
            added: song.added,
            upd: Date.now(),
            deleted: false,
            ...song.drive ? { drive: song.drive.id, driveName: song.drive.name } : {}
          });
          if (meta.listDirty) await this.store.changeMeta(song.id, (m) => ({ ...m, listDirty: false }));
        }
        const here = new Set(this.session.songs.map((s) => s.id));
        for (const [id, at] of this.removed) {
          const row = this.rows.get(id);
          if (!row || row.deleted || here.has(id) || at < row.upd) continue;
          const { id: _, drive: _d, driveName: _n, ...names } = row;
          await this.put(id, { ...names, upd: Date.now(), deleted: true });
        }
      } catch (e) {
        console.warn(e);
        if (refused(errorCode(e))) this.readOnly = true;
      }
      this.changed();
    }
    async put(id, row) {
      await timed(this.db.doc(`${ROWS}/${id}`).set(row));
      this.rows.set(id, { id, ...row });
    }
  };

  // src/shared/sync.ts
  var FIXES = "gl2_fixes";
  var CARDS = "gl2_cards";
  var KEPT = 3;
  var FixSync = class {
    /** `maySend`: he has been told what is shared and has left it on. Reading needs neither. */
    constructor(session, store, hooks, maySend = () => true) {
      this.session = session;
      this.store = store;
      this.hooks = hooks;
      this.maySend = maySend;
      session.on((change) => {
        if (change === "song" || change === "status") this.watch();
        if (change === "edit") this.edited();
      });
    }
    db = null;
    stop = [];
    watching = "";
    readOnly = false;
    /** Songs whose shared document has been read for real on this visit. */
    seen = /* @__PURE__ */ new Set();
    timers = /* @__PURE__ */ new Map();
    chain = Promise.resolve();
    get available() {
      return !!this.db && !this.readOnly;
    }
    async start() {
      this.db = await arrival("db");
      if (!this.db) return;
      addEventListener("online", () => void this.sendAll());
      this.watch();
      await this.sendAll();
    }
    /** Sending became allowed: what waited goes now. */
    resume() {
      this.watching = "";
      this.watch();
      void this.sendAll();
    }
    /** A change made here is already saved and versioned: what is left is to send it. */
    edited() {
      const id = this.session.song?.record.id;
      if (!id || id === DEMO_ID) return;
      this.later(id);
    }
    run(job) {
      this.chain = this.chain.then(job).catch((e) => console.warn(e));
      return this.chain;
    }
    /** Send in a while. A new edit does not wait out the long pause after a failure. */
    later(id, ms = 1500) {
      if (!this.db || this.readOnly) return;
      const due = Date.now() + ms;
      const planned = this.timers.get(id);
      if (planned && planned.due <= due) return;
      clearTimeout(planned?.timer);
      const timer2 = window.setTimeout(() => {
        this.timers.delete(id);
        void this.send(id);
      }, ms);
      this.timers.set(id, { timer: timer2, due });
    }
    /** What an earlier visit, or a stretch without a connection, left unsent. */
    async sendAll() {
      for (const id of await this.store.metaKeys()) {
        const m = await this.store.meta(id);
        if (m.cardDirty) await this.sendCard(id);
        if (m.dirty) await this.send(id);
      }
    }
    /** Read, settle, then write: never over a version this device has not seen. */
    send(id) {
      return this.run(async () => {
        if (!this.db || this.readOnly || !this.maySend()) return;
        const meta = await this.store.meta(id);
        if (!meta.dirty || !meta.version) return;
        try {
          const snap = await timed(this.db.doc(`${FIXES}/${id}`).get());
          if (snap.metadata.fromCache) throw { code: "unavailable" };
          this.seen.add(id);
          const push = await this.settle(id, snap.exists ? readVersion(snap.data()) : null, false);
          if (push) await this.write(id, push);
        } catch (e) {
          this.failed(e, id);
        }
      });
    }
    async write(id, v) {
      await timed(this.db.doc(`${FIXES}/${id}`).set(v));
      await this.store.changeMeta(id, (m) => m.version?.rev === v.rev ? { ...m, dirty: false } : m);
    }
    failed(e, id) {
      if (refused(errorCode(e))) this.readOnly = true;
      else this.later(id, 2e4);
    }
    watch() {
      const s = this.session.song;
      const id = s && s.record.id !== DEMO_ID && s.analysis.beats.length ? s.record.id : "";
      if (!this.db || id === this.watching) return;
      for (const off of this.stop) off();
      this.stop = [];
      this.watching = id;
      if (!id) return;
      this.stop.push(
        this.db.doc(`${FIXES}/${id}`).onSnapshot(
          (snap) => {
            const theirs = snap.exists ? readVersion(snap.data()) : null;
            const real = !snap.metadata.fromCache;
            void this.run(async () => {
              if (this.watching !== id) return;
              if (real) this.seen.add(id);
              const push = await this.settle(id, theirs, !real);
              if (push && real && !this.readOnly && this.maySend()) await this.write(id, push).catch((e) => this.failed(e, id));
            });
          },
          (e) => {
            if (refused(errorCode(e))) this.readOnly = true;
          }
        ),
        this.db.doc(`${CARDS}/${id}`).onSnapshot(
          (snap) => {
            const d = snap.data();
            if (!d || typeof d.card !== "object") return;
            const at = Number(d.upd) || 0;
            void this.run(async () => {
              const m = await this.store.meta(id);
              if (at <= (m.cardAt ?? 0)) return;
              await this.store.changeMeta(id, (x) => ({ ...x, card: d.card, cardAt: at }));
              this.hooks.card(id);
            });
          },
          () => {
          }
        )
      );
    }
    /**
     * Merge the shared version into this device's. Returns what has to be written.
     * A correction made here meanwhile is already saved with its own version, so
     * the merge is redone until it was made from what is really saved.
     */
    async settle(id, theirs, cached) {
      for (; ; ) {
        const song = this.session.song?.record.id === id ? this.session.song : null;
        const meta = await this.store.meta(id);
        let mine = meta.version ?? null;
        if (!mine) {
          const local = await this.store.fixes(id);
          if (local && !isEmptyFixes(local)) {
            const an = meta.an ?? song?.analysis.version;
            const ref = meta.ref ?? (song?.analysis.beats.length ? refOf(song.analysis, local) : void 0);
            if (an && ref) mine = nextVersion(null, local, ref, an, 0);
          }
        }
        if (cached && !theirs) return null;
        const merged = merge(mine, theirs);
        let lost = merged.lost;
        if (!lost && mine && merged.mine && mine.rev !== merged.mine.rev && hasWork(mine.fixes) && !hasWork(merged.mine.fixes)) lost = mine;
        const changed = merged.mine && merged.mine.rev !== meta.version?.rev;
        let stale = false;
        const unchanged = (m) => !(stale = m.version?.rev !== meta.version?.rev);
        if (changed) {
          const next = merged.mine;
          const change = (m) => unchanged(m) ? { ...m, version: next, dirty: !!merged.push, kept: lost ? [lost, ...m.kept ?? []].slice(0, KEPT) : m.kept ?? [], an: next.an, ref: next.ref } : m;
          await this.store.changeMeta(id, change);
          if (stale) continue;
          await this.apply(id, next, !!song);
          if (lost) this.hooks.lost(id);
        } else if (merged.push) {
          await this.store.changeMeta(id, (m) => unchanged(m) ? { ...m, dirty: true } : m);
          if (stale) continue;
        }
        return merged.push;
      }
    }
    async apply(id, v, open) {
      const edits = this.session.edits;
      const now = await this.store.meta(id);
      if (now.version?.rev !== v.rev || this.session.edits !== edits) return;
      const s = this.session.song;
      if (!open || !s || s.record.id !== id) {
        await this.store.putFixes(id, v.fixes);
        return;
      }
      await this.session.showShared(v);
    }
    /** The newest correction from this device that another one replaced. */
    async kept(id) {
      return (await this.store.meta(id)).kept?.[0] ?? null;
    }
    /** Put it back, as a new change that wins over the other. */
    async restore(id) {
      const s = this.session.song;
      const old = await this.kept(id);
      if (!old || !s || s.record.id !== id) return;
      await this.store.changeMeta(id, (m) => ({ ...m, kept: (m.kept ?? []).filter((k) => k.rev !== old.rev) }));
      this.session.setFixes(old.an === s.analysis.version ? old.fixes : adopt(old.fixes, old.ref, s.analysis), true);
    }
    async saveCard(id, card) {
      const upd = Date.now();
      await this.store.changeMeta(id, (m) => ({ ...m, card, cardAt: upd, cardDirty: id !== DEMO_ID }));
      await this.sendCard(id);
    }
    async sendCard(id) {
      const { card, cardAt, cardDirty } = await this.store.meta(id);
      if (!cardDirty || !this.db || this.readOnly || !this.maySend()) return;
      try {
        const theirs = await timed(this.db.doc(`${CARDS}/${id}`).get());
        if (theirs.metadata.fromCache) return;
        if (!(Number(theirs.data()?.upd) > (cardAt ?? 0)))
          await timed(this.db.doc(`${CARDS}/${id}`).set({ card, upd: cardAt }));
        await this.store.changeMeta(id, (m) => m.cardAt === cardAt ? { ...m, cardDirty: false } : m);
      } catch (e) {
        if (refused(errorCode(e))) this.readOnly = true;
      }
    }
  };

  // src/i18n/en.ts
  var en = {
    appName: "Groove Lab",
    songs: "Songs",
    chooseSong: "{0} {1}. Choose a song.",
    sectionsAndLoop: "Loop and sections",
    settings: "Settings",
    close: "Close",
    done: "Done",
    cancel: "Cancel",
    undo: "Undo",
    off: "Off",
    on: "On",
    auto: "Auto",
    play: "Play",
    pause: "Pause",
    loop: "Loop",
    countIn: "Count-in",
    click: "Click",
    fixBeat: "Fix beat",
    slower: "Slower",
    faster: "Faster",
    speed: "Speed",
    speedOpen: "{1} BPM {0}%. Choose a speed.",
    speedPreparing: "Getting {0}% ready…",
    speedPresets: "Quick speeds",
    bpm: "BPM",
    Intro: "Intro",
    Verse: "Verse",
    "Pre-chorus": "Pre-chorus",
    Chorus: "Chorus",
    Bridge: "Bridge",
    Break: "Break",
    Solo: "Solo",
    Outro: "Outro",
    Song: "Song",
    Part: "Part",
    partLetter: "Part {0}",
    guess: "{0}?",
    nextIn: "{0} in {1} bars",
    nextInOne: "{0} in 1 bar",
    nextNow: "Fill now! Next: {0}",
    barsLeft: "{0} bars left",
    barsLeftOne: "Last bar",
    loopLeft: "Loop: {0} bars left",
    loopLeftOne: "Loop: last bar",
    countingIn: "Counting in",
    yourClock: "You keep the time",
    getReady: "Get ready",
    noBeatShort: "No beat yet",
    lastSection: "Last part of the song",
    beatOf: "Beat {0} of {1}",
    barBeat: "Bar {0}, beat {1}",
    barWord: "bar · beat",
    waveLabel: "Waveform. Drag sideways or use the arrow keys to move through the song.",
    mapLabel: "Song parts. Tap one to loop it, tap its neighbour to add it.",
    partLabel: "{0}, {1} bars",
    partLabelLoop: "{0}, {1} bars, in the loop",
    loadingSong: "Opening {0}…",
    buildingDemo: "Making the demo groove…",
    analysing: "Listening to the song…",
    stageListen: "Listening to the song…",
    stageBeat: "Finding the beat…",
    stageBeatPct: "Finding the beat… {0}%",
    stageLoad: "Getting the beat finder… {0}%",
    refineListen: "You can play. Listening again…",
    refineBeat: "You can play. Refining the beat… {0}%",
    troubleRough: "This is only a quick first beat: the full search did not finish.",
    troubleOld: "The new beat finder did not work this time, so the older method found the beat.",
    troubleUnsupported: "This device cannot run the new beat finder, so the older method found the beat.",
    tryAgain: "Try again",
    hide: "Hide",
    offerNew: "A newer beat search is ready. Yours is kept.",
    offerUse: "Use it",
    useNewDetection: "Use the new beat search",
    newUsed: "The new beat search is in use.",
    credits: "Credits",
    creditsText: "The beat finder is Beat This! by CPJKU (Johannes Kepler University Linz), MIT licence. It runs on this device with rten (MIT or Apache 2.0).",
    licences: "Licence texts",
    stageParts: "Finding the parts…",
    noBeat: "I could not find the beat in this song.",
    tapAlongOpen: "Tap along",
    decodeFail: "I cannot open “{0}”. Try an MP3, WAV, M4A, OGG or FLAC file.",
    chooseOther: "Choose another song",
    missingAudio: "The sound of “{0}” is no longer on this device. Add the same file again; your fixes are kept.",
    notSaved: "This device would not save the song. It plays until you close the page.",
    fixNotSaved: "This device could not save your change (it may be full). It is kept while the page stays open.",
    soundStopped: "The sound was interrupted, so playing paused. Press Play to carry on.",
    badAudio: "This device cannot play that file, so it was not added.",
    addFailed: "That file could not be read. Pick it again.",
    notAudio: "That is not a sound file.",
    crash: "Something went wrong.",
    restart: "Start again",
    playBlocked: "The sound did not start. Tap Play again.",
    basicSound: "Using basic sound: the click may be a little less exact.",
    analysisFail: "The beat search did not finish. You can tap along instead.",
    continuing: "Carrying on where you left off.",
    fromStart: "From the start",
    beatGuess: "The app found the beat by itself. If the click sounds off, use Fix beat.",
    loopOn: "Looping {0}.",
    loopOff: "Loop off.",
    songsTitle: "Songs",
    addSong: "Add from this device",
    addHint: "Songs and your fixes are saved on this device only.",
    demoTitle: "Demo groove",
    demoArtist: "Groove Lab test song",
    unknownArtist: "Unknown artist",
    removeSong: "Remove {0}",
    removeAsk: "Remove “{0}” from this device? Your beat fixes are kept.",
    remove: "Remove",
    nowPlaying: "Playing now",
    dropHere: "Drop songs here",
    loopNext: "Loop from here",
    oneBar: "1 bar",
    twoBars: "2 bars",
    fourBars: "4 bars",
    leadIn: "Lead-in before the loop",
    playOnce: "After the loop",
    repeat: "Again",
    stop: "Stop",
    silentBar: "Silent bar",
    silentHint: "In a loop the click stops for one bar, so you keep the time.",
    oneIn4: "1 in 4",
    oneIn2: "1 in 2",
    parts: "Parts of the song",
    partsShort: "Parts",
    partsHint: "Names with a question mark are guesses. Change any of them.",
    partName: "Name of part {0}",
    partBars: "Bars {0} to {1}",
    partBarOne: "Bar {0}",
    editPart: "Change the start of part {0}",
    startLabel: "Start",
    barEarlier: "One bar earlier",
    barLater: "One bar later",
    beatEarlier: "One beat earlier",
    beatLater: "One beat later",
    barShort: "bar",
    beatShort: "beat",
    merge: "Join with the part before",
    split: "Split at bar {0}",
    splitNoRoom: "There is no room to split here. Move to a bar inside a part.",
    moveNoRoom: "The start cannot move further.",
    language: "Language",
    look: "Look",
    lookLight: "Light",
    lookStage: "Stage (dark)",
    stageView: "Stage view (sideways)",
    metronome: "Metronome",
    subdivision: "Clicks per beat",
    accent: "Louder beat 1",
    clickVolume: "Click volume",
    clickTiming: "Click timing",
    clickTimingHint: "Move the click if it sounds early or late on your speaker or headphones.",
    ms: "{0} ms",
    countInLength: "Count-in length",
    countEvery: "Count in before every loop",
    timeSig: "Time signature (this song)",
    basicToggle: "Basic sound (if playback stutters)",
    shortcuts: "Keyboard shortcuts",
    shortcutList: "Space: play or pause · Left and right: one bar · L: loop · C: click · F: fix beat · M: this is ONE · T: tap along · N: back to normal · D: drums on or off · [ and ]: speed · Page Down: play or pause · Page Up: back to the loop start",
    detectAgain: "Search for the beat again",
    detectAsk: "Search for the beat again? Your own fixes are kept.",
    about: "Groove Lab 2. It does not hear you play. The microphone is used only when you press Talk.",
    christmas: "Christmas",
    welcomeOnStart: "Christmas welcome on start",
    welcomeShow: "Play the Christmas welcome",
    signOut: "Sign out",
    fixTitle: "Fix beat",
    fixPaused: "Stopped here. Earlier and Later move the line a little, + zooms in. Then press the big button.",
    fixAim: "Drag the music until the first beat of a bar is under the 1, or tap a hit.",
    fixCheck: "1 in the wrong place? Press on it. Early or late? Nudge it. Then check the end.",
    fixTwo: "Still off somewhere else? Go there and press the button again.",
    thisIsOne: "This is ONE",
    earlier: "Earlier",
    later: "Later",
    backToDetected: "Back to detected",
    listen: "Listen",
    stopListen: "Stop",
    more: "More",
    magnet: "Snap to hits",
    zoomIn: "Zoom in",
    zoomOut: "Zoom out",
    halfTime: "Half speed beat",
    doubleTime: "Double beat",
    halfHint: "The click counts twice as fast or as slow as the band? Change it here.",
    nearEnd: "Listen near the end",
    doubtHalf: "The band seems to count half as fast as this click.",
    doubtDouble: "The band seems to count twice as fast as this click.",
    tapAlong: "Tap along",
    tapHint: "Press Start, then tap the big pad on every beat.",
    tapStart: "Start",
    tapPad: "TAP",
    tapCount: "{0} taps",
    tapUse: "Use my taps",
    tapDone: "Done: {0} beats set from your taps.",
    tapFew: "Tap at least 4 steady beats.",
    pinAt: "Pin at {0}. Tap to remove.",
    pinRemoved: "Pin removed.",
    pinSet: "Set. Two bars are looping so you can check.",
    fixUndone: "Undone.",
    fixReset: "Back to what the app detected. Undo brings your fix back.",
    fixWave: "Zoomed waveform for fixing the beat. Arrow keys move, Enter sets ONE.",
    songPosition: "Jump to another place in the song",
    altFailed: "That file could not be used as a drums-off version.",
    syncLost: "Another device saved a different fix for this song. Yours is kept.",
    useMine: "Use mine",
    bringBack: "Bring back my fix",
    oddFaster: "With this pin the song would run {0}% faster here. Is this really the ONE?",
    oddSlower: "With this pin the song would run {0}% slower here. Is this really the ONE?",
    oddDropped: "This pin does not fit your earlier ones, so {0} of them would be removed. Is this really the ONE?",
    keepPin: "Yes, use it",
    pinMarked: "Beat 1 marked.",
    fillWord: "fill",
    fillCue: "Fill warning sound",
    fillCueHint: "The click sounds different through the last bar before a new part.",
    unsure: "beat unsure",
    waveBars: "Bars on the waveform",
    me: "Progress",
    who: "Who is practising?",
    meName: "Me",
    addName: "Add a name",
    nameLabel: "Name",
    save: "Save",
    nameEmpty: "Type a name first.",
    nameTaken: "That name is already in use.",
    saveFailed: "That did not save. Try again in a moment.",
    viewOnly: "You can look, but only an editor can change this.",
    renameName: "Rename",
    removeName: "Delete",
    deleteProfileAsk: "This deletes the practice history and goal of {0} for everyone, on every device. It cannot be undone.",
    deleteLocalAsk: "Delete the practice history of {0} from this device? It cannot be undone.",
    takeUnnamed: "Add the practice done without a name",
    today: "Today",
    ofGoal: "{0} of {1} min",
    goalDone: "Goal met!",
    streakDays: "{0} days in a row",
    streakOne: "1 day in a row",
    streakNone: "Meet the goal to start a streak",
    dailyGoal: "Daily goal",
    minutes: "{0} min",
    last30: "Last 30 days",
    chartLabel: "Minutes practised on each of the last 30 days. Goal: {0} minutes.",
    goalLine: "goal {0}",
    dayLine: "{0} min · {1} loops · up to {2}%",
    recent: "Recent days",
    noPractice: "Nothing yet. Press Play and it counts by itself.",
    goalToast: "Daily goal met: {0} minutes. Well done!",
    stLocal: "Saved on this device.",
    stLoading: "Connecting…",
    stSynced: "Saved online, the same on every device.",
    stOffline: "Offline. Saved here and sent later.",
    stReadonly: "View only. Saved on this device.",
    move: "Move progress by code",
    moveHint: "Make a code here and load it on another device. Codes from the first Groove Lab work too.",
    makeCode: "Make a code",
    copyCode: "Copy",
    copied: "Copied.",
    loadCode: "Load this code",
    pasteHere: "Paste a code here",
    codeLabel: "Your code",
    imported: "Progress added to {0}.",
    importedMe: "Progress added.",
    e_empty: "There is no progress in that code.",
    e_bad: "That code is incomplete or changed. Copy the whole code again.",
    e_app: "That code belongs to another app.",
    e_ver: "That code is from a newer version of the app.",
    e_big: "That code is too long.",
    say: "Say",
    sayTitle: "Say what you want",
    sayPlaceholder: "Type it or say it",
    go: "Go",
    mic: "Talk",
    micStop: "Stop listening",
    listening: "Listening…",
    micFail: "I could not hear you. Type it, or use the microphone key on your keyboard.",
    micTip: "To talk, tap the box and use the microphone key on your keyboard.",
    thinking: "Thinking…",
    notUnderstood: "I did not catch that. Try “loop the first verse and chorus” or “slower by 2 BPM”.",
    examples: "Try saying",
    eg1: "loop the first verse and chorus",
    eg2: "slower by 2 BPM",
    eg3: "play from the top",
    eg4: "75 percent speed",
    eg5: "click on",
    eg6: "stop the loop",
    didSpeed: "Speed {0}%",
    didLoop: "Looping {0}",
    didPart: "Jumped to {0}",
    didLoopBars: "Looping {0} bars",
    didStart: "From the start",
    didSub: "Clicks per beat: {0}",
    didClickOn: "Click on",
    didClickOff: "Click off",
    didLeadOn: "Lead-in on",
    didLeadOff: "Lead-in off",
    didDrumsOn: "Drums back in",
    didDrumsOff: "Drums out. Your turn!",
    noAlt: "Add a drums-off version first, under “About this song”.",
    didLater: "Beat 1 moved later",
    didEarlier: "Beat 1 moved earlier",
    didPause: "Paused",
    didReset: "Back to normal",
    noPart: "There is no {0} in this song",
    didDone: "Done",
    climb: "Speed Climb",
    climbHint: "One part repeats and gets 5% faster every few passes. Too fast? One tap steps back. The app cannot hear you, so you are the judge.",
    climbPart: "Which part",
    climbLoop: "The current loop",
    climbStart: "Start speed",
    climbTarget: "Goal speed",
    climbPasses: "Passes per step",
    climbShort: "Speed up",
    climbGo: "Start climbing",
    climbPass: "pass {0} of {1}",
    climbNext: "next {0}%",
    climbTop: "goal speed",
    tooFast: "Too fast",
    climbEnd: "End climb",
    climbRate: "How did {0}% go?",
    rateClean: "Clean",
    rateNearly: "Nearly",
    rateNo: "Not yet",
    climbSaved: "{0}: {1}% clean. Saved.",
    climbEnded: "Speed Climb stopped.",
    partBest: ", best {0}%",
    drumsOn: "Drums on",
    drumsOff: "Drums off",
    fromDrive: "From Google Drive",
    driveSearch: "Search your Drive",
    search: "Search",
    driveEmpty: "No sound files found.",
    driveLoading: "Looking in Drive…",
    driveMore: "Show more",
    driveGetting: "Downloading {0}…",
    driveReconnect: "Google Drive needs to be reconnected in Claude settings.",
    driveNotConnected: "Google Drive is not connected to Claude.",
    driveDenied: "Drive access was not allowed.",
    driveBusy: "Drive is busy. Try again in a minute.",
    driveTooBig: "That file could not be downloaded, it may be too large. Save it to the phone and add it from there.",
    driveFail: "Google Drive did not answer. Try again.",
    back: "Back",
    aboutSong: "About this song",
    identify: "Identify this song",
    cardWhich: "Which song is this?",
    cardMatches: "Matches from Spotify, the closest length first.",
    cardSearching: "Searching Spotify…",
    cardNoSpotify: "Spotify could not be searched from here.",
    cardType: "Song name and artist",
    sameLength: "same length",
    useTyped: "Use what I typed",
    cardLoading: "Getting drummer, groove and practice details…",
    cardBusy: "Claude is busy. Try again in a minute.",
    cardFail: "The song details did not arrive.",
    notThis: "Not this song",
    refresh: "Refresh details",
    openSpotify: "Open in Spotify",
    drummer: "Drummer",
    groove: "The groove",
    difficulty: "Difficulty {0} of 5",
    plan: "Practice plan",
    startStep: "Start",
    facts: "Fun facts",
    learnNext: "Learn next",
    makePlaylist: "Make a Spotify playlist",
    makingPlaylist: "Making the playlist…",
    openPlaylist: "Open playlist",
    needsPremium: "Needs Spotify Premium",
    playlistFail: "The playlist could not be made. Try again.",
    source: "Facts come from Spotify and from Claude’s music knowledge. They can be wrong for less known songs.",
    confidenceLow: "Claude is not sure about this one.",
    tempoOk: "Tempo check: about {0} BPM, {1}. It matches.",
    tempoOff: "Tempo check: the song is usually about {0} BPM in {1}. Here it reads {2} BPM in {3}/4.",
    useBpm: "Use {0} BPM",
    useSig: "Switch to {0}",
    drumsOffTitle: "Drums-off version",
    drumsOffHint: "Make a version without drums in Moises or LALAL.AI, save it, then add it here. Loops and parts stay the same.",
    addAlt: "Add drums-off file",
    removeAltB: "Remove drums-off version",
    altAligned: "Lined up with the song.",
    altUnsure: "It could not be matched exactly, so the timing may drift.",
    altLonger: "The length differs by {0} s, so it may drift.",
    altAdding: "Lining it up…",
    sheetsTitle: "Drum sheets and lessons",
    linkTab: "Songsterr drum tab",
    linkSheets: "Musicnotes sheets",
    linkLessons: "YouTube lessons",
    sheetsNeed: "Name the song first, then the links appear here.",
    ownOnly: "This works for your own songs. Add one first.",
    addHintShared: "The music stays on this device. Song titles and your beat fixes are shared online.",
    removeListAsk: "Remove “{0}” from this device and from the shared song list? A device that has the file keeps it. Beat fixes are kept.",
    removeElsewhereAsk: "Take “{0}” off the song list? A device that has the file keeps it. Beat fixes are kept.",
    notHere: "Sound not on this device · tap to pick the file",
    getDrive: "Get it from Google Drive",
    otherFile: "That is a different file, so it was added as its own song.",
    shareNote: "Names, practice minutes, beat fixes and song titles are shared online, not the music. Switch it off in Settings.",
    shareOk: "OK",
    shareSetting: "Share online",
    shareHint: "Names, practice minutes, beat fixes and song titles go to everyone who uses this page. Never the music. Off: nothing is sent from this device.",
    sharingOff: "Sharing is off. Turn it on in Settings to change names other devices see.",
    pinMoved: "This also moved the beat in other parts of the song.",
    fixEnd: "Right here too? Then tap Done. If not, press on the 1.",
    troubleCrash: "The page closed twice while searching, so the older method found the beat."
  };

  // src/i18n/hu.ts
  var hu = {
    appName: "Groove Lab",
    songs: "Dalok",
    chooseSong: "{0} {1}. Válassz dalt.",
    sectionsAndLoop: "Ismétlés és részek",
    settings: "Beállítások",
    close: "Bezárás",
    done: "Kész",
    cancel: "Mégse",
    undo: "Visszavonás",
    off: "Ki",
    on: "Be",
    auto: "Auto",
    play: "Indítás",
    pause: "Szünet",
    loop: "Ismétlés",
    countIn: "Beszámolás",
    click: "Metronóm",
    fixBeat: "Ritmus igazítása",
    slower: "Lassabban",
    faster: "Gyorsabban",
    speed: "Sebesség",
    speedOpen: "{1} BPM {0}%. Válassz sebességet.",
    speedPreparing: "{0}% előkészítése…",
    speedPresets: "Gyors választás",
    bpm: "BPM",
    Intro: "Intró",
    Verse: "Verze",
    "Pre-chorus": "Felvezetés",
    Chorus: "Refrén",
    Bridge: "Átvezetés",
    Break: "Leállás",
    Solo: "Szóló",
    Outro: "Lezárás",
    Song: "Dal",
    Part: "Rész",
    partLetter: "{0} rész",
    guess: "{0}?",
    nextIn: "{0} {1} ütem múlva",
    nextInOne: "{0} 1 ütem múlva",
    nextNow: "Most a beütés! Jön: {0}",
    barsLeft: "Még {0} ütem",
    barsLeftOne: "Utolsó ütem",
    loopLeft: "Még {0} ütem a körből",
    loopLeftOne: "A kör utolsó üteme",
    countingIn: "Beszámolás",
    yourClock: "Most te tartod a tempót",
    getReady: "Készülj!",
    noBeatShort: "Még nincs ritmus",
    lastSection: "A dal utolsó része",
    beatOf: "{0}. ütés, összesen {1}",
    barBeat: "{0}. ütem, {1}. ütés",
    barWord: "ütem · ütés",
    waveLabel: "Hullámforma. Húzd oldalra vagy használd a nyilakat a dalban való léptetéshez.",
    mapLabel: "A dal részei. Koppints egyre az ismétléshez, a szomszédjára a bővítéshez.",
    partLabel: "{0}, {1} ütem",
    partLabelLoop: "{0}, {1} ütem, ismétlődik",
    loadingSong: "{0} megnyitása…",
    buildingDemo: "Készül a demó ritmus…",
    analysing: "Hallgatom a dalt…",
    stageListen: "Hallgatom a dalt…",
    stageBeat: "Keresem a ritmust…",
    stageBeatPct: "Keresem a ritmust… {0}%",
    stageLoad: "Töltöm a ritmuskeresőt… {0}%",
    refineListen: "Már játszhatsz. Újra meghallgatom…",
    refineBeat: "Már játszhatsz. Pontosítom a ritmust… {0}%",
    troubleRough: "Ez még csak gyors első becslés: a teljes keresés nem ért véget.",
    troubleOld: "Az új ritmuskereső most nem működött, ezért a ritmus a régi módszerrel készült.",
    troubleUnsupported: "Ez az eszköz nem tudja futtatni az új ritmuskeresőt, ezért a ritmus a régi módszerrel készült.",
    tryAgain: "Újra",
    hide: "Elrejtés",
    offerNew: "Elkészült egy újabb ritmuskeresés. A tiéd megmaradt.",
    offerUse: "Ezt kérem",
    useNewDetection: "Az új ritmuskeresés használata",
    newUsed: "Mostantól az új ritmus szól.",
    credits: "Felhasznált munkák",
    creditsText: "A ritmuskereső a Beat This!, a CPJKU (linzi Johannes Kepler Egyetem) munkája, MIT licenccel. Az eszközödön fut, az rten segítségével (MIT vagy Apache 2.0).",
    licences: "A licencek szövege",
    stageParts: "Keresem a dal részeit…",
    noBeat: "Ebben a dalban nem találtam meg a ritmust.",
    tapAlongOpen: "Kopogd le",
    decodeFail: "„{0}” nem nyitható meg. Próbáld MP3, WAV, M4A, OGG vagy FLAC fájllal.",
    chooseOther: "Másik dal választása",
    missingAudio: "„{0}” hangja már nincs meg ezen az eszközön. Add hozzá újra ugyanazt a fájlt, a javításaid megmaradtak.",
    notSaved: "Ez az eszköz nem engedte elmenteni a dalt. Az oldal bezárásáig lejátszható.",
    fixNotSaved: "Ez az eszköz nem tudta elmenteni a módosítást (lehet, hogy megtelt). Amíg az oldal nyitva van, megmarad.",
    soundStopped: "A hang megszakadt, ezért a lejátszás megállt. A folytatáshoz nyomd meg az Indítást.",
    badAudio: "Ezt a fájlt ez az eszköz nem tudja lejátszani, ezért nem került be a dalok közé.",
    addFailed: "Ezt a fájlt nem tudtam beolvasni. Válaszd ki újra.",
    notAudio: "Ez nem hangfájl.",
    crash: "Valami elromlott.",
    restart: "Újraindítás",
    playBlocked: "A hang nem indult el. Koppints még egyszer az Indításra.",
    basicSound: "Egyszerű hanglejátszás: a metronóm kicsit pontatlanabb lehet.",
    analysisFail: "A ritmuskeresés nem sikerült. Helyette lekopoghatod.",
    continuing: "Ott folytatjuk, ahol abbahagytad.",
    fromStart: "Elejéről",
    beatGuess: "A ritmust az app magától találta meg. Ha a metronóm elcsúszik, jöhet a Ritmus igazítása.",
    loopOn: "Ismétlődik: {0}.",
    loopOff: "Az ismétlés kikapcsolva.",
    songsTitle: "Dalok",
    addSong: "Dal hozzáadása az eszközről",
    addHint: "A dalok és a javításaid csak ezen az eszközön vannak elmentve.",
    demoTitle: "Demó ritmus",
    demoArtist: "Groove Lab próbadal",
    unknownArtist: "Ismeretlen előadó",
    removeSong: "{0} törlése",
    removeAsk: "Törlöd erről az eszközről ezt a dalt: „{0}”? A ritmusjavításaid megmaradnak.",
    remove: "Törlés",
    nowPlaying: "Ez szól most",
    dropHere: "Húzd ide a dalokat",
    loopNext: "Ismétlés innen",
    oneBar: "1 ütem",
    twoBars: "2 ütem",
    fourBars: "4 ütem",
    leadIn: "Ráfutás az ismétlés előtt",
    playOnce: "A kör után",
    repeat: "Újra",
    stop: "Megáll",
    silentBar: "Néma ütem",
    silentHint: "Ismétlés közben a metronóm egy ütemre elhallgat, addig te tartod a tempót.",
    oneIn4: "4-ből 1",
    oneIn2: "2-ből 1",
    parts: "A dal részei",
    partsShort: "Részek",
    partsHint: "A kérdőjeles nevek csak tippek. Bármelyiket átírhatod.",
    partName: "{0}. rész neve",
    partBars: "{0}–{1}. ütem",
    partBarOne: "{0}. ütem",
    editPart: "{0}. rész kezdetének módosítása",
    startLabel: "Kezdet",
    barEarlier: "Egy ütemmel korábban",
    barLater: "Egy ütemmel később",
    beatEarlier: "Egy ütéssel korábban",
    beatLater: "Egy ütéssel később",
    barShort: "ütem",
    beatShort: "ütés",
    merge: "Összevonás az előző résszel",
    split: "Kettévágás itt: {0}. ütem",
    splitNoRoom: "Itt nem lehet kettévágni. Menj egy rész belsejében lévő ütemre.",
    moveNoRoom: "A kezdet nem mozdítható tovább.",
    language: "Nyelv",
    look: "Megjelenés",
    lookLight: "Világos",
    lookStage: "Színpad (sötét)",
    stageView: "Színpadnézet (fektetve)",
    metronome: "Metronóm",
    subdivision: "Kattanás ütésenként",
    accent: "Hangsúlyos egy",
    clickVolume: "A metronóm hangereje",
    clickTiming: "A metronóm időzítése",
    clickTimingHint: "Ha a hangszórón vagy fülhallgatón korábbinak vagy későinek hallod, itt tolhatod el.",
    ms: "{0} ms",
    countInLength: "Beszámolás hossza",
    countEvery: "Beszámolás minden kör előtt",
    timeSig: "Ütemmutató (ennél a dalnál)",
    basicToggle: "Egyszerű hanglejátszás (ha akadozik)",
    shortcuts: "Billentyűparancsok",
    shortcutList: "Szóköz: indítás vagy szünet · Bal és jobb nyíl: egy ütem · L: ismétlés · C: metronóm · F: ritmus igazítása · M: itt az EGY · T: lekopogás · N: vissza alapra · D: dob be vagy ki · [ és ]: sebesség · Page Down: indítás vagy szünet · Page Up: vissza a kör elejére",
    detectAgain: "Ritmus újrakeresése",
    detectAsk: "Keressem újra a ritmust? A saját javításaid megmaradnak.",
    about: "Groove Lab 2. A játékodat nem hallja. A mikrofont csak a Beszélek gomb használja.",
    christmas: "Karácsony",
    welcomeOnStart: "Karácsonyi köszöntő induláskor",
    welcomeShow: "Karácsonyi köszöntő lejátszása",
    signOut: "Kijelentkezés",
    fixTitle: "Ritmus igazítása",
    fixPaused: "Itt állt meg. A Korábbra és a Későbbre picit arrébb viszi a vonalat, a + nagyít. Aztán: Itt az EGY!",
    fixAim: "Húzd a zenét, hogy egy ütem első ütése az 1 alá kerüljön, vagy koppints egy ütésre.",
    fixCheck: "Máshol van az egy? Ott nyomd meg. Siet vagy késik? Told el. Aztán nézd meg a végét.",
    fixTwo: "Máshol még elcsúszik? Menj oda, és nyomd meg újra a gombot.",
    thisIsOne: "Itt az EGY",
    earlier: "Korábbra",
    later: "Későbbre",
    backToDetected: "Eredeti ritmus",
    listen: "Hallgatás",
    stopListen: "Állj",
    more: "Továbbiak",
    magnet: "Ütéshez igazít",
    zoomIn: "Nagyítás",
    zoomOut: "Kicsinyítés",
    halfTime: "Feleannyi kattanás",
    doubleTime: "Kétszer annyi kattanás",
    halfHint: "Kétszer olyan gyorsan vagy lassan kattog, mint ahogy a zenekar számol? Itt átállíthatod.",
    nearEnd: "Belehallgatás a végébe",
    doubtHalf: "Úgy tűnik, a zenekar fele olyan gyorsan számol, mint a metronóm.",
    doubtDouble: "Úgy tűnik, a zenekar kétszer olyan gyorsan számol, mint a metronóm.",
    tapAlong: "Kopogd le",
    tapHint: "Nyomd meg a Kezdést, aztán minden ütésre koppints a nagy gombra.",
    tapStart: "Kezdés",
    tapPad: "KOPP",
    tapCount: "{0} koppintás",
    tapUse: "Ezt használom",
    tapDone: "Kész: {0} ütés beállítva a koppintásaidból.",
    tapFew: "Koppints legalább 4 egyenletes ütést.",
    pinAt: "Rögzített pont: {0}. Koppints a törléséhez.",
    pinRemoved: "A rögzített pont törölve.",
    pinSet: "Beállítva. Két ütem ismétlődik, hallgasd meg.",
    fixUndone: "Visszavonva.",
    fixReset: "Visszaállt az eredeti ritmus. A Visszavonás gombbal visszakapod a javításodat.",
    fixWave: "Nagyított hullámforma a ritmus igazításához. A nyilak mozgatnak, az Enter az egyet jelöli ki.",
    songPosition: "Ugrás a dal másik részére",
    altFailed: "Ezt a fájlt nem sikerült dob nélküli változatként használni.",
    syncLost: "Egy másik eszközön más javítás mentődött ehhez a dalhoz. A tiéd is megmaradt.",
    useMine: "Az enyém kell",
    bringBack: "Az én javításom vissza",
    oddFaster: "Ezzel a jelöléssel a dal itt {0}%-kal gyorsabb lenne. Tényleg ez az EGY?",
    oddSlower: "Ezzel a jelöléssel a dal itt {0}%-kal lassabb lenne. Tényleg ez az EGY?",
    oddDropped: "Ez a jelölés nem illik a korábbiakhoz, ezért közülük {0} törlődne. Tényleg ez az EGY?",
    keepPin: "Igen, ez az",
    pinMarked: "Az egy megjelölve.",
    fillWord: "beütés",
    fillCue: "Jelzőhang a beütés előtt",
    fillCueHint: "Új rész előtt az utolsó ütemben más hangon szól a metronóm.",
    unsure: "bizonytalan",
    waveBars: "Ütemek a hullámformán",
    me: "Haladás",
    who: "Ki gyakorol?",
    meName: "Én",
    addName: "Új név",
    nameLabel: "Név",
    save: "Mentés",
    nameEmpty: "Előbb írj be egy nevet.",
    nameTaken: "Ez a név már foglalt.",
    saveFailed: "Nem sikerült menteni. Próbáld újra kicsit később.",
    viewOnly: "Megnézheted, de ezt csak szerkesztő módosíthatja.",
    renameName: "Átnevezés",
    removeName: "Törlés",
    deleteProfileAsk: "{0} gyakorlási naplója és célja mindenkinél, minden eszközön törlődik. Nem vonható vissza.",
    deleteLocalAsk: "Törlöd {0} gyakorlási naplóját erről az eszközről? Nem vonható vissza.",
    takeUnnamed: "A név nélküli gyakorlás hozzáadása",
    today: "Ma",
    ofGoal: "{0} / {1} perc",
    goalDone: "Megvan a cél!",
    streakDays: "{0} napja sorban",
    streakOne: "1 napos sorozat",
    streakNone: "Teljesítsd a célt, és indul a sorozat",
    dailyGoal: "Napi cél",
    minutes: "{0} perc",
    last30: "Elmúlt 30 nap",
    chartLabel: "Gyakorolt percek az elmúlt 30 nap mindegyikén. Cél: {0} perc.",
    goalLine: "cél {0}",
    dayLine: "{0} perc · {1} kör · max. {2}%",
    recent: "Legutóbbi napok",
    noPractice: "Még üres. Nyomj Indítást, és magától számolja.",
    goalToast: "Megvan a napi cél, {0} perc. Szép volt!",
    stLocal: "Ezen az eszközön elmentve.",
    stLoading: "Kapcsolódás…",
    stSynced: "Online elmentve, minden eszközön ugyanaz.",
    stOffline: "Nincs kapcsolat. Itt elmentve, később elküldi.",
    stReadonly: "Csak megtekintés. Ezen az eszközön van elmentve.",
    move: "Haladás átvitele kóddal",
    moveHint: "Itt készíthetsz kódot, amit a másik eszközön betöltesz. Az első Groove Lab kódjai is jók.",
    makeCode: "Kód készítése",
    copyCode: "Másolás",
    copied: "Kimásolva.",
    loadCode: "Kód betöltése",
    pasteHere: "Ide illeszd be a kódot",
    codeLabel: "A kódod",
    imported: "A haladás hozzáadva: {0}.",
    importedMe: "A haladás hozzáadva.",
    e_empty: "Ebben a kódban nincs haladás.",
    e_bad: "A kód hiányos vagy megváltozott. Másold ki újra az egészet.",
    e_app: "Ez a kód egy másik alkalmazásé.",
    e_ver: "Ez a kód az alkalmazás újabb változatából való.",
    e_big: "Ez a kód túl hosszú.",
    say: "Mondd",
    sayTitle: "Mondd, mit szeretnél",
    sayPlaceholder: "Írd be vagy mondd el",
    go: "Mehet",
    mic: "Beszélek",
    micStop: "Elég",
    listening: "Figyelek…",
    micFail: "Nem hallottalak. Írd be, vagy használd a billentyűzet mikrofonját.",
    micTip: "Ha mondanád: koppints a mezőbe, és használd a billentyűzet mikrofonját.",
    thinking: "Gondolkodom…",
    notUnderstood: "Ezt nem értettem. Próbáld így: „ismételd az első verzét és refrént” vagy „lassabban 2 BPM-mel”.",
    examples: "Például",
    eg1: "ismételd az első verzét és refrént",
    eg2: "lassabban 2 BPM-mel",
    eg3: "játszd elejétől",
    eg4: "75 százalék sebesség",
    eg5: "kattogás be",
    eg6: "ismétlés ki",
    didSpeed: "Sebesség {0}%",
    didLoop: "Ismétlődik: {0}",
    didPart: "Ugrás: {0}",
    didLoopBars: "Ismétlődik {0} ütem",
    didStart: "Elejéről",
    didSub: "Kattanás ütésenként: {0}",
    didClickOn: "Metronóm be",
    didClickOff: "Metronóm ki",
    didLeadOn: "Ráfutás be",
    didLeadOff: "Ráfutás ki",
    didDrumsOn: "A dob visszajött",
    didDrumsOff: "Dob nélkül szól. Te jössz!",
    noAlt: "Előbb adj hozzá dob nélküli változatot az „Erről a dalról” résznél.",
    didLater: "Az egy későbbre került",
    didEarlier: "Az egy korábbra került",
    didPause: "Megállítva",
    didReset: "Vissza alapra",
    noPart: "Ebben a dalban nincs ilyen rész: {0}",
    didDone: "Kész",
    climb: "Gyorsuló gyakorlás",
    climbHint: "Egy rész ismétlődik, és néhány körönként 5%-kal gyorsul. Ha túl gyors, egy koppintással visszalép. Az app nem hall téged, te döntöd el, hogy ment.",
    climbPart: "Melyik rész",
    climbLoop: "A mostani ismétlés",
    climbStart: "Kezdő sebesség",
    climbTarget: "Célsebesség",
    climbPasses: "Körök lépésenként",
    climbShort: "Gyorsítás",
    climbGo: "Indulás",
    climbPass: "{0}. kör, összesen {1}",
    climbNext: "utána {0}%",
    climbTop: "célsebesség",
    tooFast: "Túl gyors",
    climbEnd: "Gyorsítás vége",
    climbRate: "Milyen volt {0}%-on?",
    rateClean: "Tisztán ment",
    rateNearly: "Majdnem",
    rateNo: "Még nem",
    climbSaved: "{0}: {1}% tisztán. Elmentve.",
    climbEnded: "A gyorsuló gyakorlás leállt.",
    partBest: ", legjobb {0}%",
    drumsOn: "Dobbal",
    drumsOff: "Dob nélkül",
    fromDrive: "Google Drive-ról",
    driveSearch: "Keresés a Drive-on",
    search: "Keresés",
    driveEmpty: "Nincs hangfájl.",
    driveLoading: "Keresés a Drive-on…",
    driveMore: "Továbbiak",
    driveGetting: "{0} letöltése…",
    driveReconnect: "A Google Drive-ot újra kell csatlakoztatni a Claude beállításaiban.",
    driveNotConnected: "A Google Drive nincs a Claude-hoz csatlakoztatva.",
    driveDenied: "A Drive-hozzáférés nincs engedélyezve.",
    driveBusy: "A Drive most elfoglalt. Próbáld újra egy perc múlva.",
    driveTooBig: "Ezt a fájlt nem sikerült letölteni, talán túl nagy. Mentsd le a telefonra, és onnan add hozzá.",
    driveFail: "A Google Drive nem válaszolt. Próbáld újra.",
    back: "Vissza",
    aboutSong: "Erről a dalról",
    identify: "Dal azonosítása",
    cardWhich: "Melyik dal ez?",
    cardMatches: "Spotify-találatok, elöl a hasonló hosszúságú.",
    cardSearching: "Keresés a Spotifyon…",
    cardNoSpotify: "Innen nem lehet a Spotifyon keresni.",
    cardType: "Dalcím és előadó",
    sameLength: "egyforma hosszú",
    useTyped: "Maradjon, amit beírtam",
    cardLoading: "Jönnek a dobos, a groove és a gyakorlás részletei…",
    cardBusy: "Claude most elfoglalt. Próbáld újra egy perc múlva.",
    cardFail: "Nem érkeztek meg a dal adatai.",
    notThis: "Nem ez a dal",
    refresh: "Adatok frissítése",
    openSpotify: "Megnyitás Spotifyon",
    drummer: "A dobos",
    groove: "A groove",
    difficulty: "Nehézség: {0} / 5",
    plan: "Gyakorlási terv",
    startStep: "Indítás",
    facts: "Érdekességek",
    learnNext: "Ezeket is megtanulhatod",
    makePlaylist: "Spotify lejátszási lista készítése",
    makingPlaylist: "Készül a lista…",
    openPlaylist: "Lista megnyitása",
    needsPremium: "Spotify Premium kell hozzá",
    playlistFail: "A listát nem sikerült elkészíteni. Próbáld újra.",
    source: "Az adatok a Spotifyról és Claude zenei tudásából származnak. Kevésbé ismert dalnál tévedhetnek.",
    confidenceLow: "Ebben Claude nem biztos.",
    tempoOk: "Tempóellenőrzés: kb. {0} BPM, {1}. Egyezik.",
    tempoOff: "Tempóellenőrzés: a dal általában kb. {0} BPM, {1}. Itt {2} BPM, {3}/4 látszik.",
    useBpm: "Legyen {0} BPM",
    useSig: "Váltás erre: {0}",
    drumsOffTitle: "Dob nélküli változat",
    drumsOffHint: "Készíts dob nélküli változatot a Moises vagy a LALAL.AI oldalon, mentsd le, és add hozzá itt. Az ismétlés és a részek ugyanazok maradnak.",
    addAlt: "Dob nélküli fájl hozzáadása",
    removeAltB: "Dob nélküli változat törlése",
    altAligned: "A dalhoz igazítva.",
    altUnsure: "Nem sikerült pontosan összeilleszteni, ezért elcsúszhat.",
    altLonger: "{0} mp a hosszkülönbség, ezért elcsúszhat.",
    altAdding: "Igazítás…",
    sheetsTitle: "Dobkották és leckék",
    linkTab: "Dobtab a Songsterren",
    linkSheets: "Kották a Musicnotes-on",
    linkLessons: "Leckék a YouTube-on",
    sheetsNeed: "Előbb azonosítsd a dalt, és itt megjelennek a linkek.",
    ownOnly: "Ez a saját dalaidnál működik. Előbb adj hozzá egyet.",
    addHintShared: "A zene ezen az eszközön marad. A dalcímek és a ritmusjavítások online megosztódnak.",
    removeListAsk: "Törlöd ezt: „{0}”? Erről az eszközről és a közös dallistából is eltűnik. Ahol megvan a fájl, ott megmarad. A ritmusjavítások is megmaradnak.",
    removeElsewhereAsk: "Leveszed a listáról ezt: „{0}”? Ahol megvan a fájl, ott megmarad. A ritmusjavítások is megmaradnak.",
    notHere: "A hangja nincs meg ezen az eszközön · koppints, és válaszd ki a fájlt",
    getDrive: "Letöltés a Google Drive-ról",
    otherFile: "Ez egy másik fájl, ezért külön dalként került be.",
    shareNote: "A nevek, a gyakorlási percek, a ritmusjavítások és a dalcímek online megosztódnak, a zene nem. A Beállításokban kikapcsolható.",
    shareOk: "Rendben",
    shareSetting: "Online megosztás",
    shareHint: "A neveket, a gyakorlási perceket, a ritmusjavításokat és a dalcímeket mindenki látja, aki ezt az oldalt használja. A zene soha nem megy el. Kikapcsolva erről az eszközről semmit nem küld.",
    sharingOff: "A megosztás ki van kapcsolva. Kapcsold be a Beállításokban, ha a többi eszközön is látszó neveket módosítanád.",
    pinMoved: "Ez a dal más részein is elmozdította a ritmust.",
    fixEnd: "Itt is jó? Akkor nyomj Készt. Ha nem, nyomd meg a gombot az egynél.",
    troubleCrash: "Az oldal kétszer bezárult keresés közben, ezért a ritmus a régi módszerrel készült."
  };

  // src/i18n/i18n.ts
  var lang = "en";
  var texts = { en, hu };
  var currentLang = () => lang;
  function t(key, ...args) {
    let s = texts[lang][key];
    args.forEach((a, i) => s = s.replaceAll(`{${i}}`, () => String(a)));
    return s;
  }
  function sectionName(label, guessed) {
    const name = label in en ? t(label) : label;
    return guessed ? t("guess", name) : name;
  }
  function setLang(l) {
    lang = l;
    document.documentElement.lang = l;
    for (const el of document.querySelectorAll("[data-t]")) el.textContent = t(el.dataset.t);
    for (const el of document.querySelectorAll("[data-al]")) el.setAttribute("aria-label", t(el.dataset.al));
  }

  // src/store/db.ts
  var NAME = "groovelab2";
  var STORES = ["songs", "audio", "analysis", "fixes"];
  var META = "#meta";
  var Store = class {
    db = null;
    /** False when the browser refuses to save; the app then keeps songs until closed. */
    ok = false;
    /** What could not be saved. Always newer than what is on disk, so it wins. */
    memory = /* @__PURE__ */ new Map();
    async open() {
      this.db = await new Promise((resolve) => {
        try {
          const req = indexedDB.open(NAME, 1);
          req.onupgradeneeded = () => {
            for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
          };
          req.onsuccess = () => {
            req.result.onversionchange = () => req.result.close();
            resolve(req.result);
          };
          req.onerror = () => resolve(null);
          req.onblocked = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
      this.ok = !!this.db;
    }
    run(store, mode, fn) {
      return new Promise((resolve, reject) => {
        if (!this.db) return resolve(void 0);
        try {
          const tx = this.db.transaction(store, mode);
          const req = fn(tx.objectStore(store));
          tx.oncomplete = () => resolve(req.result);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
        } catch (err) {
          reject(err);
        }
      });
    }
    async get(store, key) {
      const held3 = this.memory.get(`${store}/${key}`);
      if (held3 !== void 0 || !this.db) return held3;
      return this.run(store, "readonly", (s) => s.get(key)).catch(() => void 0);
    }
    /** Returns false when it could only be kept in memory. */
    async put(store, key, value) {
      if (this.db) {
        try {
          await this.run(store, "readwrite", (s) => s.put(value, key));
          this.memory.delete(`${store}/${key}`);
          return true;
        } catch {
        }
      }
      this.memory.set(`${store}/${key}`, value);
      return false;
    }
    async del(store, key) {
      this.memory.delete(`${store}/${key}`);
      if (this.db) await this.run(store, "readwrite", (s) => s.delete(key)).catch(() => void 0);
    }
    async songs() {
      const disk = await this.run("songs", "readonly", (s) => s.getAll()).catch(() => []) ?? [];
      const held3 = [...this.memory].filter(([k]) => k.startsWith("songs/")).map(([, v]) => v);
      const saved = [...disk.filter((s) => !held3.some((h2) => h2.id === s.id)), ...held3];
      return saved.sort((a, b) => a.added - b.added);
    }
    song = (id) => this.get("songs", id);
    putSong = (r) => this.put("songs", r.id, r);
    audio = (id) => this.get("audio", id);
    putAudio = (id, blob) => this.put("audio", id, blob);
    /** `engine` is the engine that was asked, which is what a later visit looks for. */
    analysis = (id, engine) => this.get("analysis", `${id}|${engine}`);
    putAnalysis = (id, engine, a) => this.put("analysis", `${id}|${engine}`, a);
    fixes = (id) => this.get("fixes", id);
    putFixes = (id, f) => this.put("fixes", id, f);
    putAlt = (id, blob) => this.put("audio", `${id}#alt`, blob);
    delAlt = (id) => this.del("audio", `${id}#alt`);
    meta = async (id) => await this.get("fixes", id + META) ?? {};
    /** Read, change and write a song's meta in one step, so no change is lost. */
    changeMeta(id, change) {
      return this.update(id, change).then((r) => r.meta);
    }
    /**
     * The fixes and what is known about them, written together: either both are
     * on disk or both are held in memory. Returns false when only in memory.
     */
    saveFixes(id, fixes, change) {
      return this.update(id, change, fixes).then((r) => r.saved);
    }
    update(id, change, fixes) {
      const key = `fixes/${id}${META}`;
      const own = `fixes/${id}`;
      let meta;
      const inMemory = async () => {
        if (!meta) {
          const old = this.memory.get(key) ?? await this.run("fixes", "readonly", (s) => s.get(id + META)).catch(() => void 0);
          meta = change(old ?? {});
        }
        if (fixes !== void 0) this.memory.set(own, fixes);
        this.memory.set(key, meta);
        return { meta, saved: false };
      };
      const db = this.db;
      if (!db) return inMemory();
      return new Promise((resolve) => {
        const failed = () => void inMemory().then(resolve);
        try {
          const tx = db.transaction("fixes", "readwrite");
          const store = tx.objectStore("fixes");
          const req = store.get(id + META);
          req.onsuccess = () => {
            meta = change(this.memory.get(key) ?? req.result ?? {});
            try {
              if (fixes !== void 0) store.put(fixes, id);
              store.put(meta, id + META);
            } catch {
              tx.abort();
            }
          };
          tx.oncomplete = () => {
            this.memory.delete(key);
            if (fixes !== void 0) this.memory.delete(own);
            resolve({ meta, saved: true });
          };
          tx.onabort = failed;
        } catch {
          failed();
        }
      });
    }
    async metaKeys() {
      const saved = (await this.run("fixes", "readonly", (s) => s.getAllKeys()).catch(() => []) ?? []).map(String);
      for (const k of this.memory.keys()) if (k.startsWith("fixes/")) saved.push(k.slice(6));
      return [...new Set(saved.filter((k) => k.endsWith(META)).map((k) => k.slice(0, -META.length)))];
    }
    /** The sound and the cache go; the player's fixes stay, ready if the song comes back. */
    async remove(id, engines) {
      await this.del("songs", id);
      await this.del("audio", id);
      await this.delAlt(id);
      for (const v of engines) await this.del("analysis", `${id}|${v}`);
    }
  };

  // src/ui/dom.ts
  function $(id) {
    const el = document.getElementById(id);
    if (!el) throw new Error(`missing #${id}`);
    return el;
  }
  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === void 0 || v === false) continue;
      if (typeof v === "function") el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : String(v));
    }
    for (const c of children) if (c !== false && c !== null && c !== void 0) el.append(c);
    return el;
  }
  function icon(name) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS(ns, "use");
    use.setAttribute("href", `#i-${name}`);
    svg.append(use);
    return svg;
  }
  function setText(el, text3) {
    if (el.textContent !== text3) el.textContent = text3;
  }
  var formatTime = (s) => {
    const v = Math.max(0, Math.floor(s || 0));
    return `${Math.floor(v / 60)}:${String(v % 60).padStart(2, "0")}`;
  };
  function holdRepeat(button, step, start2 = () => {
  }) {
    let timer2 = 0;
    let byPointer = false;
    const stop = () => clearTimeout(timer2);
    button.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      byPointer = true;
      start2();
      step(e.shiftKey);
      const again = (wait) => {
        timer2 = window.setTimeout(() => {
          step(e.shiftKey);
          again(110);
        }, wait);
      };
      again(450);
    });
    for (const type of ["pointerup", "pointerleave", "pointercancel", "blur"]) button.addEventListener(type, stop);
    button.addEventListener("contextmenu", (e) => e.preventDefault());
    button.addEventListener("click", (e) => {
      if (byPointer) {
        byPointer = false;
        return;
      }
      start2();
      step(e.shiftKey);
    });
  }

  // src/ui/feedback.ts
  var timer = 0;
  var held2 = 0;
  var waiting = 0;
  function toast(text3, action, ms = 4500, important = false) {
    clearTimeout(waiting);
    if (!important && !action && Date.now() < held2) {
      waiting = window.setTimeout(() => toast(text3, action, ms), held2 - Date.now());
      return;
    }
    held2 = important ? Date.now() + ms : 0;
    const box = $("toast");
    $("toastText").textContent = text3;
    const btn = $("toastBtn");
    btn.hidden = !action;
    if (action) {
      btn.textContent = action.label;
      btn.onclick = () => {
        hideToast();
        action.run();
      };
    }
    box.hidden = false;
    clearTimeout(timer);
    if (ms) timer = window.setTimeout(hideToast, ms);
  }
  function hideToast() {
    held2 = 0;
    clearTimeout(waiting);
    $("toast").hidden = true;
  }
  function announce(text3) {
    $("live").textContent = text3;
  }
  function ask(question, yes, danger = false) {
    const dialog2 = $("dAsk");
    $("askText").textContent = question;
    const ok = $("askYes");
    ok.textContent = t(yes);
    ok.className = `btn ${danger ? "danger" : "primary"}`;
    return new Promise((resolve) => {
      const finish = (answer) => {
        resolve(answer);
        if (dialog2.open) dialog2.close();
      };
      ok.onclick = () => finish(true);
      $("askNo").onclick = () => finish(false);
      dialog2.onclose = () => !dialog2.open && finish(false);
      if (!dialog2.open) dialog2.showModal();
      $(danger ? "askNo" : "askYes").focus();
    });
  }

  // src/ui/helpers.ts
  var localBpmAt = localBpm;
  function nearestBarBeat(map, t2) {
    const n = nearestBeat(map, t2);
    const i = Math.max(0, barIndexOf(map, n));
    const here = map.bars[i];
    const next = map.bars[i + 1];
    if (!here) return n;
    return next && next.beat - n < n - here.beat ? next.beat : here.beat;
  }
  function setBpbOf(fixes, bpb, a) {
    return setBpb(fixes, bpb, mainMeter(a));
  }

  // src/ui/pads.ts
  var Pads = class {
    constructor(root) {
      this.root = root;
    }
    bpb = 0;
    lit = -2;
    /** `beat` is 0-based, or -1 for none. */
    show(bpb, beat) {
      if (bpb !== this.bpb) {
        this.bpb = bpb;
        this.lit = -2;
        this.root.classList.toggle("dense", bpb > 4);
        this.root.replaceChildren(
          ...Array.from({ length: bpb }, (_, i) => h("div", { class: i === 0 ? "pad one" : "pad", "aria-hidden": "true" }, String(i + 1)))
        );
      }
      if (beat !== this.lit) {
        this.root.children[this.lit]?.classList.remove("on");
        this.lit = beat;
        this.root.children[beat]?.classList.add("on");
      }
      this.root.setAttribute("aria-label", t("beatOf", Math.max(1, beat + 1), bpb));
    }
  };

  // src/ui/colors.ts
  var SECTION = {
    Intro: "--intro",
    Verse: "--blue",
    "Pre-chorus": "--green",
    Chorus: "--chorus",
    Bridge: "--amber",
    Break: "--green",
    Solo: "--amber",
    Outro: "--intro",
    Song: "--intro"
  };
  var sectionVar = (label) => SECTION[label] ?? "--blue";
  function palette() {
    const style = getComputedStyle(document.documentElement);
    const cache = /* @__PURE__ */ new Map();
    return {
      get(name) {
        let v = cache.get(name);
        if (v === void 0) cache.set(name, v = style.getPropertyValue(name).trim());
        return v;
      }
    };
  }

  // src/ui/songmap.ts
  var barsIn = (map, s) => Math.max(1, barIndexOf(map, s.endBeat - 1) - barIndexOf(map, s.startBeat) + (map.bars[0] && s.startBeat < map.bars[0].beat ? 0 : 1));
  var shownName = (s) => {
    const name = s.tag ? t("partLetter", s.tag) : sectionName(s.label, false);
    const numbered = s.nr ? `${name} ${s.nr}` : name;
    return !s.tag && s.conf < 0.6 ? t("guess", numbered) : numbered;
  };
  var SongMap = class {
    constructor(root, pick) {
      this.root = root;
      this.pick = pick;
    }
    parts = [];
    current = -1;
    build(map, loop, pins = false, best = () => 0) {
      const focused = this.parts.indexOf(document.activeElement);
      this.current = -1;
      this.parts = (map?.sections ?? []).map((s, i) => {
        const bars = barsIn(map, s);
        const looped = !!loop && s.startBeat >= loop.from && s.endBeat <= loop.to;
        const pct = best(s.startBeat, s.endBeat);
        const guess = s.conf < 0.6;
        const button = h(
          "button",
          {
            type: "button",
            class: `part${looped ? " looped" : ""}${guess ? " guess" : ""}${pct ? " rated" : ""}`,
            "aria-label": t(looped ? "partLabelLoop" : "partLabel", shownName(s), bars) + (pct ? t("partBest", pct) : ""),
            "aria-pressed": pins ? void 0 : String(looped),
            style: `--sec: var(${sectionVar(s.label)}); flex-grow: ${bars}`,
            onclick: () => this.pick(i)
          },
          h("i"),
          h("span", {}, shownName(s)),
          pct ? h("small", {}, `${pct}%`) : false
        );
        if (pins && map) {
          const a = timeOfBeat(map, s.startBeat);
          const b = timeOfBeat(map, s.endBeat);
          for (const p of map.pins)
            if (!p.tap && p.t >= a && p.t < b) button.append(h("span", { class: "pin", style: `left:${100 * (p.t - a) / (b - a)}%` }));
        }
        return button;
      });
      this.root.replaceChildren(...this.parts);
      if (focused >= 0) this.parts[Math.min(focused, this.parts.length - 1)]?.focus();
    }
    /** Mark the part being played and how far through it we are. */
    progress(index, fraction) {
      const el = this.parts[index];
      if (index !== this.current) {
        const old = this.parts[this.current];
        old?.classList.remove("cur");
        old?.style.removeProperty("--p");
        this.current = index;
        if (el) {
          el.classList.add("cur");
          const r = this.root;
          if (el.offsetLeft < r.scrollLeft || el.offsetLeft + el.offsetWidth > r.scrollLeft + r.clientWidth)
            r.scrollLeft = el.offsetLeft - (r.clientWidth - el.offsetWidth) / 2;
        }
      }
      el?.style.setProperty("--p", Math.max(0, Math.min(1, fraction)).toFixed(3));
    }
  };

  // src/ui/wave.ts
  var TILE = 512;
  var HEAD = 20;
  var FOOT = 20;
  function scaleOf(peaks) {
    if (!peaks || peaks.pps >= 200 || !peaks.low.length) return (v) => v / 255;
    const loud = (a) => Uint8Array.from(a).sort()[Math.floor(a.length * 0.99)];
    const top = Math.max(1, loud(peaks.low), loud(peaks.high));
    const table = Array.from({ length: 256 }, (_, v) => Math.pow(Math.min(1, v / top), 0.8));
    return (v) => table[v];
  }
  var WaveView = class {
    constructor(canvas, opts) {
      this.canvas = canvas;
      this.opts = opts;
      this.ctx = canvas.getContext("2d");
      new ResizeObserver(() => this.resize()).observe(canvas);
      canvas.addEventListener("pointerdown", (e) => this.down(e));
      canvas.addEventListener("pointermove", (e) => this.move(e));
      canvas.addEventListener("pointerup", (e) => this.up(e));
      canvas.addEventListener("pointercancel", (e) => this.up(e, true));
    }
    ctx;
    data = { map: null, peaks: null, onsets: [], duration: 0, loop: null, names: [] };
    tiles = /* @__PURE__ */ new Map();
    colors = palette();
    w = 0;
    h = 0;
    dpr = 1;
    /** Seconds across the whole canvas. */
    span = 8;
    t = 0;
    scale = (v) => v / 255;
    drag = null;
    pinch = null;
    pointers = /* @__PURE__ */ new Map();
    onZoom = () => {
    };
    onResize = () => {
    };
    resize() {
      const r = this.canvas.getBoundingClientRect();
      if (!r.width || !r.height) return;
      this.dpr = Math.min(2, window.devicePixelRatio || 1);
      this.w = r.width;
      this.h = r.height;
      this.canvas.width = Math.round(r.width * this.dpr);
      this.canvas.height = Math.round(r.height * this.dpr);
      this.tiles.clear();
      this.draw(this.t);
      this.onResize();
    }
    set(data) {
      if (data.peaks !== this.data.peaks) this.scale = scaleOf(data.peaks);
      this.data = data;
      this.tiles.clear();
    }
    /** New theme: read the colours again. */
    restyle() {
      this.colors = palette();
      this.tiles.clear();
    }
    setSpan(seconds) {
      const s = Math.max(0.35, Math.min(40, seconds));
      if (Math.abs(s - this.span) < 1e-3) return;
      this.span = s;
      this.tiles.clear();
    }
    get visibleSpan() {
      return this.span;
    }
    get pps() {
      return (this.w || 360) / this.span;
    }
    get dragging() {
      return !!this.drag?.moved;
    }
    timeAtX(clientX) {
      const r = this.canvas.getBoundingClientRect();
      return this.t + (clientX - r.left - this.w * this.opts.head) / this.pps;
    }
    down(e) {
      this.pointers.set(e.pointerId, e.clientX);
      this.canvas.setPointerCapture(e.pointerId);
      if (this.pointers.size === 2) {
        const [a, b] = [...this.pointers.values()];
        this.pinch = { gap: Math.abs(a - b) || 1, span: this.span };
        this.drag = null;
        return;
      }
      this.drag = { id: e.pointerId, x: e.clientX, t: this.t, moved: false, pps: this.pps };
    }
    /** Two fingers change how much of the song is shown. */
    move(e) {
      if (!this.pointers.has(e.pointerId)) return;
      this.pointers.set(e.pointerId, e.clientX);
      if (this.pinch) {
        if (this.pointers.size < 2) return;
        const [a, b] = [...this.pointers.values()];
        this.setSpan(this.pinch.span * this.pinch.gap / (Math.abs(a - b) || 1));
        this.onZoom(this.span);
        this.draw(this.t);
        return;
      }
      const d = this.drag;
      if (!d || d.id !== e.pointerId) return;
      const dx = e.clientX - d.x;
      if (!d.moved && Math.abs(dx) < 6) return;
      if (!d.moved) this.opts.onGrab?.();
      d.moved = true;
      const t2 = Math.max(0, Math.min(this.data.duration, d.t - dx / d.pps));
      this.opts.onMove(t2, false, "drag");
    }
    up(e, cancelled = false) {
      this.pointers.delete(e.pointerId);
      if (this.pinch) {
        if (!this.pointers.size) this.pinch = null;
        return;
      }
      const d = this.drag;
      if (!d || d.id !== e.pointerId) return;
      this.drag = null;
      if (d.moved) this.opts.onMove(Math.max(0, Math.min(this.data.duration, d.t - (e.clientX - d.x) / d.pps)), true, "drag");
      else if (!cancelled) this.opts.onMove(Math.max(0, Math.min(this.data.duration, this.timeAtX(e.clientX))), true, "tap");
    }
    tile(i) {
      let c = this.tiles.get(i);
      if (c) return c;
      c = document.createElement("canvas");
      c.width = Math.ceil(TILE * this.dpr);
      c.height = this.canvas.height;
      this.paint(c.getContext("2d"), i);
      this.tiles.set(i, c);
      while (this.tiles.size > 6) {
        let far = i;
        for (const k of this.tiles.keys()) if (Math.abs(k - i) > Math.abs(far - i)) far = k;
        this.tiles.delete(far);
      }
      return c;
    }
    paint(g, index) {
      const { map, peaks, duration } = this.data;
      const C = this.colors;
      const H = this.h;
      const pps = this.pps;
      const t0 = index * TILE / pps;
      const t1 = (index + 1) * TILE / pps;
      const X = (t2) => (t2 - t0) * pps;
      g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      const top = HEAD;
      const bottom = H - FOOT;
      const mid = (top + bottom) / 2;
      const amp = Math.max(4, (bottom - top) / 2 - 2);
      const condensed = C.get("--f-num");
      if (map?.bars.length) {
        g.fillStyle = C.get("--sunk");
        g.globalAlpha = 0.55;
        map.bars.forEach((b, i) => {
          if (i % 2 === 0) return;
          const a = timeOfBeat(map, b.beat);
          const z = timeOfBeat(map, b.beat + b.bpb);
          if (z >= t0 && a <= t1) g.fillRect(X(a), top, X(z) - X(a), bottom - top);
        });
        g.globalAlpha = 1;
      }
      if (peaks && peaks.low.length) {
        const { low, high, pps: rate } = peaks;
        const step = 2;
        for (let pass = 0; pass < 2; pass++) {
          const src = pass ? low : high;
          g.fillStyle = C.get(pass ? "--wave-low" : "--wave-high");
          for (let x = 0; x < TILE; x += step) {
            const t2 = t0 + x / pps;
            if (t2 > duration) break;
            const i0 = Math.max(0, Math.floor(t2 * rate));
            const i1 = Math.max(i0 + 1, Math.floor((t2 + step / pps) * rate));
            let v = 0;
            for (let i = i0; i < i1 && i < src.length; i++) if (src[i] > v) v = src[i];
            const half = this.scale(v) * amp * (pass ? 0.92 : 1);
            g.fillRect(x, mid - half, step - 0.5, Math.max(1, half * 2));
          }
        }
      }
      if (map?.beats.length) {
        const from = Math.max(map.first, beatAt(map, t0 - 60 / pps));
        for (const [a, z] of unsureRuns(map))
          this.unsure(g, X(timeOfBeat(map, map.first + a)), X(timeOfBeat(map, map.first + z)), bottom);
        for (let n = from; n <= endBeat(map); n++) {
          const t2 = n < endBeat(map) ? timeOfBeat(map, n) : Infinity;
          if (t2 > t1 + 60 / pps) break;
          const x = Math.round(X(t2)) + 0.5;
          const bi = barIndexOf(map, n);
          const bar = bi >= 0 ? map.bars[bi] : null;
          const down = !!bar && (n - bar.beat) % bar.bpb === 0;
          g.fillStyle = C.get("--ink");
          if (down) {
            g.globalAlpha = 0.85;
            g.fillRect(x - 1.5, top, 3, bottom - top);
            g.globalAlpha = 1;
            const y = bottom + 7;
            g.beginPath();
            g.moveTo(x, y - 6);
            g.lineTo(x + 5, y);
            g.lineTo(x, y + 6);
            g.lineTo(x - 5, y);
            g.fill();
            g.font = `700 15px ${condensed}`;
            g.textBaseline = "middle";
            g.textAlign = "left";
            g.fillText(String(bi + 1), x + 8, y + 1);
          } else {
            g.globalAlpha = this.opts.editing ? 0.6 : 0.28;
            g.fillRect(x - (this.opts.editing ? 1 : 0.5), top, this.opts.editing ? 2 : 1, bottom - top);
            g.globalAlpha = 0.7;
            g.beginPath();
            g.arc(x, bottom + 7, 2.5, 0, Math.PI * 2);
            g.fill();
            g.globalAlpha = 1;
          }
        }
      }
      if (map) {
        g.font = `600 14px ${condensed}`;
        g.textBaseline = "middle";
        g.textAlign = "left";
        map.sections.forEach((s, i) => {
          const a = timeOfBeat(map, s.startBeat);
          const z = i === map.sections.length - 1 ? duration : timeOfBeat(map, s.endBeat);
          if (z < t0 || a > t1) return;
          const color = C.get(sectionVar(s.label));
          g.fillStyle = color;
          g.globalAlpha = 0.2;
          g.fillRect(X(a), 0, X(z) - X(a), HEAD - 2);
          g.globalAlpha = 1;
          g.fillRect(X(a), 0, X(z) - X(a), 4);
          g.fillRect(X(a), 0, 2, HEAD - 2);
          g.fillStyle = C.get("--ink");
          g.fillText(this.data.names[i] ?? "", X(a) + 7, HEAD / 2 + 2);
        });
      }
      if (this.opts.editing) {
        g.fillStyle = C.get("--orange");
        for (const o of this.data.onsets) {
          if (o.t < t0 - 0.1 || o.strength < 0.25) continue;
          if (o.t > t1 + 0.1) break;
          const x = X(o.t);
          const s = 3 + 4 * o.strength;
          g.beginPath();
          g.moveTo(x - s / 1.5, top);
          g.lineTo(x + s / 1.5, top);
          g.lineTo(x, top + s + 2);
          g.fill();
        }
      }
    }
    unsure(g, a, b, bottom) {
      g.save();
      g.beginPath();
      g.rect(a, bottom - 6, b - a, 6);
      g.clip();
      g.strokeStyle = this.colors.get("--amber");
      g.lineWidth = 2;
      for (let x = a - 6; x < Math.min(b, a + 2 * TILE); x += 6) {
        g.beginPath();
        g.moveTo(x, bottom);
        g.lineTo(x + 6, bottom - 6);
        g.stroke();
      }
      g.restore();
    }
    draw(t2) {
      this.t = t2;
      const g = this.ctx;
      const { w, h: h2, dpr } = this;
      if (!w) return;
      const C = this.colors;
      const pps = this.pps;
      const headX = Math.round(w * this.opts.head);
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, this.canvas.width, this.canvas.height);
      const left = t2 - headX / pps;
      const first = Math.floor(left * pps / TILE);
      const last = Math.floor((left + w / pps) * pps / TILE);
      for (let i = first; i <= last; i++) {
        const x = Math.round((i * TILE / pps - left) * pps * dpr);
        g.drawImage(this.tile(i), x, 0);
      }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      const X = (s) => headX + (s - t2) * pps;
      const { loop, map, duration } = this.data;
      g.fillStyle = C.get("--sunk");
      if (X(0) > 0) g.fillRect(0, 0, X(0), h2);
      if (X(duration) < w) g.fillRect(Math.max(0, X(duration)), 0, w, h2);
      if (!this.opts.editing) {
        g.fillStyle = C.get("--surface");
        g.globalAlpha = 0.5;
        g.fillRect(0, HEAD, headX, h2 - HEAD - FOOT);
        g.globalAlpha = 1;
      }
      if (loop) {
        const a = X(loop.a);
        const b = X(loop.b);
        g.fillStyle = C.get("--bg");
        g.globalAlpha = 0.72;
        if (a > 0) g.fillRect(0, HEAD, a, h2 - HEAD);
        if (b < w) g.fillRect(b, HEAD, w - b, h2 - HEAD);
        g.globalAlpha = 1;
        g.fillStyle = C.get("--green");
        for (const [x, dir] of [[a, 1], [b, -1]]) {
          g.fillRect(x - 2, HEAD, 4, h2 - HEAD);
          g.fillRect(x, HEAD, 10 * dir, 4);
          g.fillRect(x, h2 - 4, 10 * dir, 4);
        }
      }
      if (map?.sections.length) {
        let i = map.sections.findIndex((s, k) => k === map.sections.length - 1 || timeOfBeat(map, s.endBeat) > left);
        if (i >= 0 && timeOfBeat(map, map.sections[i].startBeat) < left + 6 / pps) {
          const name = this.data.names[i] ?? "";
          g.font = `600 14px ${C.get("--f-num")}`;
          const width = g.measureText(name).width + 14;
          const end = i === map.sections.length - 1 ? duration : timeOfBeat(map, map.sections[i].endBeat);
          const x = Math.min(0, X(end) - width - 4);
          g.fillStyle = C.get("--surface");
          g.fillRect(x, 0, width, HEAD - 2);
          g.fillStyle = C.get(sectionVar(map.sections[i].label));
          g.fillRect(x, 0, width, 4);
          g.fillStyle = C.get("--ink");
          g.textBaseline = "middle";
          g.textAlign = "left";
          g.fillText(name, x + 7, HEAD / 2 + 2);
        }
      }
      if (this.opts.editing && map) {
        for (const pin of map.pins) {
          if (pin.tap) continue;
          const x = X(pin.t);
          if (x < -20 || x > w + 20) continue;
          g.fillStyle = C.get("--ink");
          g.fillRect(x - 1.5, HEAD, 3, h2 - HEAD - 12);
          g.beginPath();
          g.arc(x, h2 - 11, 9, 0, Math.PI * 2);
          g.fill();
          g.fillStyle = C.get("--surface");
          g.beginPath();
          g.arc(x, h2 - 11, 3, 0, Math.PI * 2);
          g.fill();
        }
      }
      g.fillStyle = C.get("--ink");
      g.fillRect(headX - 3, 0, 6, h2);
      g.fillStyle = C.get("--orange");
      g.fillRect(headX - 1.5, 1.5, 3, h2 - 3);
    }
  };

  // src/ui/fixbeat.ts
  var FINGER = 0.08;
  var FixBeat = class {
    constructor(session, sync) {
      this.session = session;
      this.sync = sync;
      this.wave = new WaveView($("fixWave"), {
        head: 0.5,
        editing: true,
        onGrab: () => this.stopCheck(),
        onMove: (time, final, how) => this.move(time, final, how)
      });
      this.wave.onZoom = (span) => this.bars = span / this.barSeconds();
      this.map = new SongMap($("fixMap"), (i) => this.jump(i));
      this.pads = new Pads($("fixPads"));
      this.bind();
    }
    dialog = $("dFix");
    wave;
    map;
    pads;
    /** The song time under the line while paused. */
    view = 0;
    bars = 2;
    raf = 0;
    /** Music is playing here: on from the line, or a two bar loop after a ONE. */
    check = null;
    pin;
    /** The line was put here on purpose, to the millisecond: ONE takes it as it is. */
    exact = false;
    taps = null;
    tapping = false;
    glide = 0;
    hint = "fixAim";
    /** After a ONE: the end of the song has not been listened to yet. */
    toCheck = false;
    /** The last ONE moved other parts too: how long the undo stack was just after it. */
    moved = 0;
    /** The grid on screen: a refined one numbers its beats differently. */
    grid = null;
    onClose = () => {
    };
    get open() {
      return this.dialog.open;
    }
    bind() {
      $("bFixDone").onclick = () => this.dialog.close();
      this.dialog.addEventListener("close", () => this.closed());
      $("bOne").onclick = () => void this.one();
      $("bMine").onclick = async () => {
        this.stopCheck();
        const id = this.session.song?.record.id;
        if (id) await this.sync.restore(id);
        this.pin = void 0;
        this.render();
      };
      $("bNewGrid").onclick = () => {
        this.stopCheck();
        this.session.useNewer();
        this.pin = void 0;
        this.render();
      };
      let fresh = true;
      for (const [id, dir] of [["bEarlier", -1], ["bLater", 1]])
        holdRepeat($(id), (fine) => {
          const by = dir * (fine ? 1e-3 : 0.01);
          if (!this.check) return this.step(by);
          this.shift(by, fresh);
          fresh = false;
        }, () => fresh = true);
      $("bListen").onclick = () => this.playPause();
      $("bFixUndo").onclick = () => this.undo();
      $("bBack").onclick = () => {
        this.session.backToDetected();
        this.pin = void 0;
        this.toCheck = false;
        this.moved = 0;
        this.hint = "fixReset";
        this.render();
      };
      $("bMagnet").onclick = () => {
        this.session.setPrefs({ magnet: !this.session.prefs.magnet });
        this.render();
      };
      $("bZoomIn").onclick = () => this.zoom(1 / 1.5);
      $("bZoomOut").onclick = () => this.zoom(1.5);
      $("bMore").onclick = () => {
        const more = $("fixMore");
        more.hidden = !more.hidden;
        $("bMore").setAttribute("aria-expanded", String(!more.hidden));
        if (!more.hidden) more.scrollIntoView({ block: "nearest" });
      };
      $("bHalf").onclick = () => this.factor(0.5);
      $("bDoubt").onclick = () => {
        const song = this.session.song;
        const f = song && tempoDoubt(song.analysis);
        if (f) this.factor(f);
      };
      $("bDouble").onclick = () => this.factor(2);
      $("bTapOpen").onclick = () => this.openTaps();
      $("bNearEnd").onclick = () => this.nearEnd();
      $("bMovedUndo").onclick = () => this.undo();
      const pad = $("bTapPad");
      pad.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        this.tap(e.timeStamp);
      });
      pad.addEventListener("keydown", (e) => {
        if (e.key !== " " && e.key !== "Enter") return;
        e.preventDefault();
        if (!e.repeat) this.tap(e.timeStamp);
      });
      pad.addEventListener("keyup", (e) => e.preventDefault());
      $("bTapUse").onclick = () => this.useTaps();
      $("bTapCancel").onclick = () => this.closeTaps();
      this.dialog.addEventListener("keydown", (e) => this.key(e));
    }
    show(tap = false) {
      const s = this.session;
      const song = s.song;
      const p = s.player;
      if (!song || !p || this.dialog.open) return;
      const now = p.state().t;
      p.pause();
      s.setFixing(true);
      const map = song.map;
      this.view = map.bars.length ? timeOfBeat(map, map.bars[Math.max(0, barIndexOf(map, nearestBeat(map, now + 0.02)))].beat) : now;
      this.pin = void 0;
      this.bars = 2;
      this.exact = false;
      this.hint = "fixAim";
      this.toCheck = false;
      this.moved = 0;
      this.check = null;
      $("fixMore").hidden = true;
      $("bMore").setAttribute("aria-expanded", "false");
      this.closeTaps();
      this.dialog.showModal();
      this.render();
      if (tap) this.openTaps();
      else $("fixWave").focus();
    }
    closed() {
      const s = this.session;
      cancelAnimationFrame(this.glide);
      s.player?.pause();
      this.check = null;
      this.tapping = false;
      this.taps = null;
      s.setFixing(false);
      if (!s.loop) s.seek(this.view);
      s.persistNow();
      cancelAnimationFrame(this.raf);
      this.raf = 0;
      this.onClose();
    }
    barSeconds() {
      const map = this.session.song?.map;
      if (!map || map.beats.length < 2) return 2.4;
      return periodAt(map, this.view) * map.bpb;
    }
    zoom(by) {
      this.bars = Math.max(0.25, Math.min(6, this.bars * by));
      this.wave.setSpan(this.bars * this.barSeconds());
      this.draw();
    }
    render() {
      const s = this.session;
      const song = s.song;
      if (!song || !this.dialog.open) return;
      const map = song.map;
      if (this.grid !== song.analysis) {
        this.grid = song.analysis;
        this.pin = void 0;
      }
      $("bNewGrid").hidden = !s.offer;
      void this.sync.kept(song.record.id).then((v) => {
        if (s.song === song) $("bMine").hidden = !v;
      });
      this.wave.set({
        map: map.found ? map : null,
        peaks: song.analysis.peaks,
        onsets: song.analysis.onsets,
        duration: song.record.duration,
        loop: null,
        names: map.sections.map(shownName)
      });
      this.wave.setSpan(this.bars * this.barSeconds());
      this.map.build(map, null, true);
      setText($("fixHint"), t(this.hint));
      $("bNearEnd").hidden = !this.toCheck || !map.found;
      $("fixMoved").hidden = this.moved !== song.history.size || !this.moved;
      this.renderMeter();
      const doubt = map.found && song.fixes.factor === 1 && song.fixes.period === void 0 ? tempoDoubt(song.analysis) : null;
      $("fixDoubt").hidden = !doubt;
      if (doubt) {
        setText($("fixDoubtText"), t(doubt === 0.5 ? "doubtHalf" : "doubtDouble"));
        setText($("bDoubt"), t(doubt === 0.5 ? "halfTime" : "doubleTime"));
      }
      const magnet = $("bMagnet");
      magnet.setAttribute("aria-pressed", String(s.prefs.magnet));
      setText(magnet, `${t("magnet")}: ${t(s.prefs.magnet ? "on" : "off")}`);
      setText($("listenText"), t(this.check ? "stopListen" : "listen"));
      $("listenIcon").setAttribute("href", this.check ? "#i-pause" : "#i-play");
      $("bFixUndo").disabled = !song.history.size;
      $("bBack").disabled = !(song.fixes.anchors.length || song.fixes.factor !== 1 || song.fixes.period || song.fixes.slide);
      $("bHalf").disabled = !map.found;
      $("bDouble").disabled = !map.found;
      $("bHalf").setAttribute("aria-pressed", String(song.fixes.factor === 0.5));
      $("bDouble").setAttribute("aria-pressed", String(song.fixes.factor === 2));
      for (const id of ["bOne", "bEarlier", "bLater", "bListen"])
        $(id).disabled = !map.found;
      const pins = map.pins.filter((p) => !p.tap);
      const list2 = $("pinList");
      list2.hidden = !pins.length;
      list2.replaceChildren(
        ...pins.map((p) => {
          const b = h("button", { type: "button", class: "btn", "aria-label": t("pinAt", formatTime(p.t)), onclick: () => this.unpin(p.beat) });
          b.append(formatTime(p.t), icon("close"));
          return b;
        })
      );
      this.draw();
    }
    /** The time signature, for a song heard in the wrong one. */
    renderMeter() {
      const song = this.session.song;
      const map = song.map;
      $("fixMeter").hidden = !map.found;
      const choices = [[3, "3/4"], [4, "4/4"], [6, "6/8"]];
      if (map.bpb === 2 || mainMeter(song.analysis) === 2) choices.unshift([2, "2/4"]);
      const seg2 = $("fixMeterSeg");
      const focused = Array.from(seg2.children).indexOf(document.activeElement);
      seg2.replaceChildren(
        ...choices.map(
          ([bpb, label]) => h("button", { type: "button", "aria-pressed": String(map.bpb === bpb), "data-bpb": bpb, onclick: () => this.meter(bpb) }, label)
        )
      );
      if (focused >= 0) seg2.children[focused]?.focus();
    }
    meter(bpb) {
      const s = this.session;
      const song = s.song;
      if (!song || song.map.bpb === bpb) return;
      this.stopCheck();
      s.setFixes(setBpbOf(song.fixes, bpb, song.analysis));
      this.pin = void 0;
      this.render();
    }
    draw() {
      if (!this.raf) this.raf = requestAnimationFrame(() => this.frame());
    }
    frame() {
      this.raf = 0;
      const s = this.session;
      const song = s.song;
      const p = s.player;
      if (!song || !p || !this.dialog.open) return;
      const st = p.state();
      const live = st.playing;
      const time = live ? st.t : this.view;
      this.wave.draw(time);
      const map = song.map;
      const pos = map.found ? positionAt(map, time + 0.012) : null;
      this.pads.show(pos?.bpb ?? map.bpb, pos?.beat ? pos.beat - 1 : -1);
      if (map.found) {
        const i = sectionIndexAt(map, Math.max(map.first, pos.n));
        const part = map.sections[i];
        if (part) {
          const a = timeOfBeat(map, part.startBeat);
          this.map.progress(i, (time - a) / Math.max(0.1, timeOfBeat(map, part.endBeat) - a));
        }
      }
      if (live) this.draw();
      else if (this.check && !st.playing) {
        this.check = null;
        this.render();
      }
    }
    /* ---------- Moving the music under the line ---------- */
    move(time, final, how) {
      cancelAnimationFrame(this.glide);
      this.stopCheck();
      this.exact = false;
      this.pin = void 0;
      if (!final) {
        this.view = time;
        this.draw();
        return;
      }
      const song = this.session.song;
      if (!song) return;
      if (how === "tap") {
        const hit = snapToHit(time, clearHits(song.analysis), 22 / this.wave.pps);
        this.glideTo(this.session.prefs.magnet ? hit : time);
      } else {
        this.view = time;
        const reach = Math.min(0.07, 8 / this.wave.pps);
        const hit = this.session.prefs.magnet ? snapToHit(time, clearHits(song.analysis), reach) : time;
        this.exact = hit === time && reach < 0.07;
        if (hit !== time) this.glideTo(hit);
        else this.draw();
      }
    }
    glideTo(to) {
      cancelAnimationFrame(this.glide);
      const from = this.view;
      this.view = to;
      if (matchMedia("(prefers-reduced-motion: reduce)").matches || Math.abs(to - from) < 1e-4) return this.draw();
      const start2 = performance.now();
      const step = (now) => {
        const k = Math.min(1, (now - start2) / 120);
        this.wave.draw(from + (to - from) * (1 - (1 - k) ** 2));
        if (k < 1) this.glide = requestAnimationFrame(step);
        else this.draw();
      };
      this.glide = requestAnimationFrame(step);
    }
    /** A small step of the line itself, never pulled back by the magnet. */
    step(by) {
      const map = this.session.song?.map;
      if (!map) return;
      cancelAnimationFrame(this.glide);
      this.view = Math.max(0, Math.min(map.duration, this.view + by));
      this.exact = true;
      this.pin = void 0;
      this.draw();
    }
    jump(i) {
      const map = this.session.song?.map;
      const part = map?.sections[i];
      if (!map || !part) return;
      this.stopCheck();
      this.view = timeOfBeat(map, part.startBeat);
      this.exact = false;
      this.pin = void 0;
      this.draw();
    }
    nearEnd() {
      const song = this.session.song;
      if (!song?.map.found) return;
      const map = song.map;
      const [a] = barRange(map, Math.max(0, map.duration - 25), 2);
      this.view = a;
      this.toCheck = false;
      this.hint = "fixEnd";
      this.listen(a);
      $("fixWave").scrollIntoView({ block: "nearest" });
    }
    /* ---------- Checking by ear ---------- */
    /** Play on from the line; stopping leaves the line where the music stopped. */
    playPause() {
      if (this.check) {
        this.stopCheck();
        this.exact = false;
        this.pin = void 0;
        this.hint = "fixPaused";
        return this.render();
      }
      const s = this.session;
      const p = s.player;
      const map = s.song?.map;
      if (!map?.found || !p) return;
      cancelAnimationFrame(this.glide);
      if (p.playing) p.pause();
      this.check = { a: this.view, b: map.duration };
      p.setLoop(null);
      p.seek(this.view);
      void s.togglePlay().then(() => this.render());
      this.render();
    }
    /** Two bars round and round, to check a ONE. */
    listen(from) {
      const s = this.session;
      const song = s.song;
      const p = s.player;
      if (!song?.map.found || !p) return;
      if (p.playing) p.pause();
      const [a, b] = barRange(song.map, from + 0.05, 2);
      const lead = Math.min(0.09, a);
      this.check = { a: a - lead, b: b - lead };
      this.view = a;
      p.setLoop(this.check);
      p.seek(this.check.a);
      void s.togglePlay().then(() => this.render());
      this.render();
    }
    stopCheck() {
      const s = this.session;
      if (!this.check) return;
      this.check = null;
      const st = s.player?.state();
      if (st?.playing && st.count === void 0) this.view = st.t;
      s.player?.pause();
      s.player?.setLoop(null);
      this.render();
    }
    /* ---------- Corrections ---------- */
    /** A pin that bends the tempo is more likely a slip than a discovery: ask. */
    confirmOdd(odd) {
      const question = odd.dropped ? t("oddDropped", odd.dropped) : odd.percent > 0 ? t("oddFaster", odd.percent) : t("oddSlower", -odd.percent);
      return ask(question, "keepPin", odd.dropped > 0);
    }
    /** "This is ONE" from the keyboard, while the song plays. */
    async markHere() {
      const s = this.session;
      const song = s.song;
      if (!song?.map.found || !s.player) return;
      const at = Math.max(0, s.player.state().t - (s.player.playing ? FINGER : 0));
      const on = song.analysis;
      let { fixes, odd } = setOne(on, song.fixes, at, s.prefs.magnet);
      if (odd && !await this.confirmOdd(odd)) return;
      if (s.song !== song) return;
      if (song.analysis !== on) fixes = setOne(song.analysis, song.fixes, at, s.prefs.magnet).fixes;
      const before = s.song.map;
      s.setFixes(fixes);
      const elsewhere = movedElsewhere(before, s.song.map, at);
      toast(t(elsewhere ? "pinMoved" : "pinMarked"), { label: t("undo"), run: () => void s.undo() }, elsewhere ? 9e3 : 6e3);
    }
    async one() {
      const s = this.session;
      const song = s.song;
      if (!song?.map.found) return;
      let at = this.view;
      const magnet = s.prefs.magnet && !this.exact;
      const p = s.player;
      if (this.check && p) {
        const st = p.state();
        if (!st.playing) return this.stopCheck();
        at = Math.max(0, st.t - FINGER * st.rate);
        if (s.prefs.magnet) at = snapToHit(at, clearHits(song.analysis), 0.12);
        this.stopCheck();
      }
      const had = song.map.pins.length > 0;
      const on = song.analysis;
      let { fixes, beat, odd } = setOne(on, song.fixes, at, magnet);
      if (odd && !await this.confirmOdd(odd)) return;
      if (s.song !== song || !this.dialog.open) return;
      if (song.analysis !== on) ({ fixes, beat } = setOne(song.analysis, song.fixes, at, magnet));
      const before = song.map;
      s.setFixes(fixes);
      this.moved = movedElsewhere(before, song.map, at) ? song.history.size : 0;
      this.pin = beat;
      this.exact = false;
      this.hint = had ? "fixTwo" : "fixCheck";
      this.toCheck = true;
      this.view = s.beatTime(beat);
      announce(t("pinSet"));
      this.listen(this.view);
    }
    shift(delta, remember) {
      const s = this.session;
      const song = s.song;
      if (!song?.map.found) return;
      const { fixes, beat } = nudge(song.analysis, song.fixes, delta, this.view, this.pin);
      s.setFixes(fixes, remember);
      this.pin = beat;
      this.render();
    }
    unpin(beat) {
      const s = this.session;
      if (!s.song) return;
      this.stopCheck();
      s.setFixes(removePin(s.song.fixes, beat));
      this.pin = void 0;
      toast(t("pinRemoved"), void 0, 2e3);
      this.render();
    }
    undo() {
      if (!this.session.undo()) return;
      this.pin = void 0;
      this.moved = 0;
      this.toCheck = false;
      this.hint = "fixAim";
      announce(t("fixUndone"));
      this.render();
    }
    factor(f) {
      const s = this.session;
      const song = s.song;
      if (!song) return;
      this.stopCheck();
      s.setFixes(setFactor(song.analysis, song.fixes, song.fixes.factor === f ? 1 : f));
      this.pin = void 0;
      this.render();
    }
    /* ---------- Tap along ---------- */
    openTaps() {
      this.stopCheck();
      this.taps = [];
      this.tapping = false;
      this.dialog.classList.add("tapping");
      $("tapBox").hidden = false;
      this.tapState();
      $("tapBox").scrollIntoView({ block: "nearest" });
      $("bTapPad").focus();
    }
    closeTaps() {
      if (this.tapping) {
        this.session.player?.pause();
        this.session.setFixing(true);
      }
      this.tapping = false;
      this.taps = null;
      this.dialog.classList.remove("tapping");
      $("tapBox").hidden = true;
    }
    tapState() {
      setText($("bTapPad"), this.tapping ? t("tapPad") : t("tapStart"));
      setText($("tapCount"), this.tapping ? t("tapCount", this.taps?.length ?? 0) : "");
      $("bTapUse").disabled = (this.taps?.length ?? 0) < 4;
    }
    tap(timeStamp) {
      const s = this.session;
      const p = s.player;
      if (!p || !this.taps) return;
      if (!this.tapping) {
        this.tapping = true;
        this.taps = [];
        p.setLoop(null);
        p.seek(Math.max(0, this.view - 1.5));
        s.setFixing(true, false);
        void s.togglePlay().then(() => this.draw());
        this.tapState();
        return;
      }
      const st = p.state();
      if (!st.playing || st.count !== void 0) return;
      const late = Math.max(0, Math.min(0.2, (performance.now() - timeStamp) / 1e3));
      this.taps.push(st.t - late * st.rate);
      const pad = $("bTapPad");
      pad.classList.add("hit");
      setTimeout(() => pad.classList.remove("hit"), 90);
      this.tapState();
    }
    useTaps() {
      const s = this.session;
      const song = s.song;
      if (!song || !this.taps) return;
      s.player?.pause();
      const result = tapAlong(song.analysis, song.fixes, this.taps, s.prefs.magnet);
      this.tapping = false;
      if (!result) {
        toast(t("tapFew"));
        this.taps = [];
        this.tapState();
        return;
      }
      s.setFixing(true);
      s.setFixes(result.fixes);
      this.view = this.taps[0];
      this.closeTaps();
      this.pin = void 0;
      this.hint = "fixCheck";
      this.toCheck = true;
      this.moved = 0;
      toast(t("tapDone", result.used));
      const map = s.song.map;
      if (map.found) {
        const bar = map.bars[Math.max(0, barIndexOf(map, nearestBeat(map, this.view)))];
        if (bar) this.view = timeOfBeat(map, bar.beat);
      }
      this.render();
    }
    key(e) {
      if (this.taps) return;
      const target = e.target;
      const onWave = target.id === "fixWave";
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        this.undo();
        return;
      }
      const map = this.session.song?.map;
      if (!map?.found) return;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const dir = e.key === "ArrowLeft" ? -1 : 1;
        const step = e.shiftKey ? 1e-3 : 0.01;
        if (this.check) this.shift(dir * step, !e.repeat);
        else this.step(dir * step);
      } else if (e.key === "PageUp" || e.key === "PageDown") {
        e.preventDefault();
        this.stopCheck();
        const n = nearestBeat(map, this.view) + (e.key === "PageUp" ? -1 : 1);
        this.view = timeOfBeat(map, Math.max(map.first, Math.min(endBeat(map) - 1, n)));
        this.pin = void 0;
        this.exact = false;
        this.draw();
      } else if (e.key === "Enter" && onWave) {
        e.preventDefault();
        this.one();
      } else if (e.key === " " && onWave) {
        e.preventDefault();
        this.playPause();
      }
    }
    /** Test hooks. */
    get viewTime() {
      return this.view;
    }
    get checking() {
      return this.check ? { ...this.check } : null;
    }
  };

  // src/ui/gift.ts
  var page = window;
  var welcome = () => page.XMAS ?? null;
  var afterWelcome = () => new Promise((resolve) => page.XMAS_Q ? page.XMAS_Q.push(resolve) : resolve());
  var covered = () => !!document.querySelector("#xmg, #xm");
  function tellBusy(busy) {
    window.GROOVE_BUSY = busy;
  }
  function onLock(run2) {
    addEventListener("xmas-lock", run2);
  }

  // src/ui/practice.ts
  var PRESETS = [60, 75, 90, 100];
  var Practice = class {
    constructor(session, hooks) {
      this.session = session;
      this.hooks = hooks;
      this.pads = new Pads($("pads"));
      this.map = new SongMap($("map"), (i) => this.pickPart(i));
      this.wave = new WaveView($("wave"), {
        head: 0.25,
        editing: false,
        onMove: (time, final, how) => this.scrub(time, final, how)
      });
      this.wave.onResize = () => this.fitWave();
      this.bind();
    }
    wave;
    map;
    pads;
    raf = 0;
    /** While the waveform is dragged: the place under the finger. */
    preview = null;
    bpmKey = "";
    icon = "";
    stageQuery = matchMedia("(orientation: landscape) and (max-height: 500px)");
    lastAnnounced = "";
    /** What the button on the waveform does just now. */
    msgAction = () => {
    };
    bind() {
      const s = this.session;
      $("bPlay").onclick = () => void s.togglePlay();
      $("bSongs").onclick = () => this.hooks.openSongs();
      $("bStageSong").onclick = () => this.hooks.openSongs();
      $("bSections").onclick = () => this.hooks.openSections();
      $("bSettings").onclick = () => this.hooks.openSettings();
      $("bTempo").onclick = () => this.hooks.openSpeed();
      $("bSlower").onclick = () => s.setSpeed(s.speed - 2);
      $("bFaster").onclick = () => s.setSpeed(s.speed + 2);
      const slider2 = $("speed");
      slider2.oninput = () => this.showSpeed(+slider2.value);
      slider2.onchange = () => s.setSpeed(+slider2.value);
      $("presets").replaceChildren(
        ...PRESETS.map((p) => h("button", { type: "button", "data-speed": p, onclick: () => s.setSpeed(p) }, `${p}%`))
      );
      $("bLoop").onclick = () => this.toggleLoop();
      $("bCount").onclick = () => this.toggleCount();
      $("bClick").onclick = () => s.setPrefs({ click: !s.prefs.click });
      $("bFix").onclick = () => this.hooks.openFix();
      $("bMe").onclick = () => this.hooks.openMe();
      $("bSay").onclick = () => this.hooks.openSay();
      $("bDrums").onclick = () => void s.setDrums(!s.drums);
      const tool = (name, pic, label, run2) => {
        const b = h("button", { type: "button", class: "toggle", "data-tool": name, onclick: run2 });
        b.append(icon(pic), h("span", { "data-t": label }, t(label)));
        return b;
      };
      const tools = h(
        "div",
        { class: "stagetools" },
        h(
          "div",
          { class: "presets", role: "group", "data-al": "speedPresets" },
          ...PRESETS.map((p) => h("button", { type: "button", "data-stagespeed": p, onclick: () => s.setSpeed(p) }, `${p}%`))
        ),
        h(
          "div",
          { class: "tools" },
          tool("songs", "down", "songs", () => this.hooks.openSongs()),
          tool("parts", "parts", "partsShort", () => this.hooks.openSections()),
          tool("count", "count", "countIn", () => this.toggleCount()),
          tool("click", "click", "click", () => s.setPrefs({ click: !s.prefs.click })),
          tool("fix", "fix", "fixBeat", () => this.hooks.openFix()),
          tool("me", "person", "me", () => this.hooks.openMe()),
          tool("say", "mic", "say", () => this.hooks.openSay()),
          tool("climb", "up", "climbShort", () => this.hooks.openClimb()),
          tool("settings", "gear", "settings", () => this.hooks.openSettings())
        )
      );
      $("pads").parentElement.append(tools);
      this.stageQuery.addEventListener("change", () => this.layout());
      $("wave").addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        e.stopPropagation();
        this.stepBar(e.key === "ArrowLeft" ? -1 : 1);
      });
      $("waveMsgBtn").onclick = () => this.msgAction();
      $("waveMsgHide").onclick = () => s.offer ? s.dismissOffer() : s.dismissTrouble();
    }
    toggleLoop() {
      const s = this.session;
      s.toggleLoop();
      announce(s.loop ? t("loopOn", this.loopName()) : t("loopOff"));
    }
    toggleCount() {
      const s = this.session;
      s.setPrefs({ countIn: s.prefs.countIn ? 0 : s.prefs.countBars });
    }
    loopName() {
      const s = this.session;
      const range = s.loopParts();
      const parts = s.song?.map.sections ?? [];
      if (!range) return "";
      const a = parts[range[0]];
      const b = parts[range[1]];
      return range[0] === range[1] ? shownName(a) : `${shownName(a)} → ${shownName(b)}`;
    }
    pickPart(i) {
      const s = this.session;
      s.tapPart(i);
      announce(s.loop ? t("loopOn", this.loopName()) : t("loopOff"));
    }
    stepBar(dir) {
      const s = this.session;
      const map = s.song?.map;
      const p = s.player;
      if (!map || !p) return;
      const now = p.state().t;
      if (!map.bars.length) return s.seek(now + 2 * dir);
      const i = barIndexOf(map, nearestBeat(map, now + 0.02));
      const here = map.bars[i] ? timeOfBeat(map, map.bars[i].beat) : 0;
      const target = dir < 0 && now - here > 0.4 ? i : i + dir;
      const bar = map.bars[Math.max(0, Math.min(map.bars.length - 1, target))];
      s.seek(timeOfBeat(map, bar.beat));
      this.refresh();
    }
    scrub(time, final, how) {
      const s = this.session;
      const map = s.song?.map;
      if (!final) this.preview = time;
      else {
        this.preview = null;
        let to = time;
        if (how === "tap" && map?.found) to = timeOfBeat(map, nearestBeat(map, time));
        s.seek(to);
      }
      this.refresh();
    }
    /** Stage view: phone on its side, or switched on by hand. */
    layout() {
      const mode = this.session.prefs.stage;
      const stage = mode === "on" || mode === "auto" && this.stageQuery.matches;
      $("app").classList.toggle("stage", stage);
      this.fitWave();
      this.refresh();
    }
    fitWave() {
      const map = this.session.song?.map;
      let bar = 2.4;
      if (map && map.beats.length > 1) bar = (map.beats[map.beats.length - 1] - map.beats[0]) / (map.beats.length - 1) * map.bpb;
      const bars = this.session.prefs.waveBars || Math.max(3, Math.min(8, ($("wave").clientWidth || 360) / 130));
      this.wave.setSpan(bar * bars);
      this.wave.draw(this.shownTime());
    }
    shownTime() {
      return this.preview ?? this.session.player?.state().t ?? 0;
    }
    /** Everything that changes when the song, the map, the loop or settings do. */
    render() {
      const s = this.session;
      const song = s.song;
      const status = s.status;
      const rec = song?.record;
      let title = "";
      let sub = "";
      if (rec) {
        const demo = rec.id === DEMO_ID;
        title = demo ? t("demoTitle") : rec.title;
        sub = demo ? t("demoArtist") : [rec.artist, rec.duration ? formatTime(rec.duration) : ""].filter(Boolean).join(" · ");
      } else if (status.kind === "loading" || status.kind === "error") {
        title = status.kind === "loading" && status.demo ? t("demoTitle") : status.title;
      }
      setText($("songTitle"), title);
      setText($("stageTitle"), title);
      $("bStageSong").setAttribute("aria-label", t("chooseSong", title, sub));
      setText($("songSub"), sub);
      $("bSongs").setAttribute("aria-label", t("chooseSong", title, sub));
      const map = song?.map ?? null;
      const looped = map?.found && s.loop ? loopTimes(map, s.loop) : null;
      this.wave.set({
        map: map?.found ? map : null,
        peaks: song?.analysis.peaks ?? null,
        onsets: [],
        duration: rec?.duration ?? 0,
        loop: looped,
        names: map?.sections.map(shownName) ?? []
      });
      this.map.build(map, s.loop, false, this.hooks.best);
      this.fitWave();
      const drums = $("bDrums");
      drums.hidden = !s.hasAlt;
      drums.setAttribute("aria-pressed", String(!s.drums));
      setText($("drumsText"), t(s.drums ? "drumsOn" : "drumsOff"));
      const prefs = s.prefs;
      $("bLoop").setAttribute("aria-pressed", String(!!s.loop));
      $("bCount").setAttribute("aria-pressed", String(prefs.countIn > 0));
      $("bClick").setAttribute("aria-pressed", String(prefs.click));
      document.querySelector('[data-tool="count"]')?.setAttribute("aria-pressed", String(prefs.countIn > 0));
      document.querySelector('[data-tool="click"]')?.setAttribute("aria-pressed", String(prefs.click));
      const usable2 = !!song && !!s.player;
      for (const id of ["bPlay", "bSlower", "bFaster", "bTempo", "speed", "bSections", "bSay"])
        $(id).disabled = !usable2;
      $("bLoop").disabled = !usable2 || !map?.found;
      $("bFix").disabled = !usable2 || !song?.analysis.peaks.low.length;
      this.showSpeed(s.speed);
      this.message();
      this.bpmKey = "";
      this.refresh();
    }
    showSpeed(pct) {
      $("speed").value = String(pct);
      $("speed").style.setProperty("--fill", `${(pct - 50) / 75 * 100}%`);
      this.paintPresets(pct);
      this.bpmKey = "";
      this.refresh();
    }
    paintPresets(pct) {
      for (const b of document.querySelectorAll("[data-speed], [data-stagespeed]"))
        b.setAttribute("aria-pressed", String(+(b.dataset.speed ?? b.dataset.stagespeed) === pct));
    }
    message() {
      const s = this.session;
      const st = s.status;
      const box = $("waveMsg");
      const btn = $("waveMsgBtn");
      let text3 = "";
      let button = "";
      let progress = -1;
      let quiet = false;
      let hide = false;
      this.msgAction = () => this.hooks.openFix(true);
      if (st.kind === "loading") text3 = st.demo ? t("buildingDemo") : t("loadingSong", st.title);
      else if (st.kind === "analysing") {
        quiet = !!s.song?.map.found;
        const pct = Math.round(st.fraction * 100);
        if (st.stage === "load") text3 = t("stageLoad", pct);
        else if (st.stage === "beat") text3 = t(quiet ? "refineBeat" : "stageBeatPct", pct);
        else text3 = t(st.stage === "listen" ? quiet ? "refineListen" : "stageListen" : "stageParts");
        progress = st.fraction;
      } else if (st.kind === "error") {
        if (st.error !== "analysis") this.msgAction = () => this.hooks.openSongs();
        if (st.error === "decode") [text3, button] = [t("decodeFail", st.title), t("chooseOther")];
        else if (st.error === "missing") [text3, button] = [t("missingAudio", st.title), t("songs")];
        else [text3, button] = [t("analysisFail"), t("tapAlongOpen")];
      } else if (s.song && !s.song.map.found) [text3, button] = [t("noBeat"), t("tapAlongOpen")];
      else if (s.song && s.offer && !s.song.offerSeen) {
        [text3, button, quiet, hide] = [t("offerNew"), t("offerUse"), true, true];
        this.msgAction = () => s.useNewer();
      } else if (s.song?.trouble) {
        const { kind, why } = s.song.trouble;
        text3 = t(why === "unsupported" ? "troubleUnsupported" : why === "crashed" ? "troubleCrash" : kind === "rough" ? "troubleRough" : "troubleOld");
        button = why === "unsupported" ? "" : t("tryAgain");
        [quiet, hide] = [true, true];
        this.msgAction = () => void s.detectAgain();
      }
      if (st.kind === "error" && st.error === "analysis" && s.song?.map.found) text3 = "";
      box.hidden = !text3;
      box.classList.toggle("quiet", quiet);
      box.classList.toggle("working", quiet && progress >= 0);
      box.parentElement.classList.toggle("noted", quiet && !box.hidden);
      setText($("waveMsgText"), text3);
      btn.hidden = !button || !hide && !s.song?.analysis.peaks.low.length && !(st.kind === "error" && st.error !== "analysis");
      setText(btn, button);
      $("waveMsgHide").hidden = !hide;
      const bar = $("waveProgress");
      bar.hidden = progress < 0;
      bar.style.setProperty("--p", String(Math.max(0, progress)));
    }
    status() {
      this.message();
      this.refresh();
    }
    /** Draw once soon; keeps drawing while the music plays. */
    refresh() {
      if (!this.raf) this.raf = requestAnimationFrame(() => this.frame());
    }
    frame() {
      this.raf = 0;
      const s = this.session;
      const player = s.player;
      const state = player?.state();
      const playing = !!state?.playing;
      const app = $("app");
      app.classList.toggle("playing", playing);
      const icon2 = playing ? "pause" : "play";
      if (this.icon !== icon2 + s.prefs.lang) {
        this.icon = icon2 + s.prefs.lang;
        $("playIcon").setAttribute("href", `#i-${icon2}`);
        setText($("playText"), t(icon2));
      }
      this.readouts(state);
      this.wave.draw(this.preview ?? state?.t ?? 0);
      if (playing || state?.wanted !== state?.rate) this.raf = requestAnimationFrame(() => this.frame());
    }
    readouts(state) {
      const s = this.session;
      const song = s.song;
      const map = song?.map;
      const time = this.preview ?? state?.t ?? 0;
      const found = !!map?.found;
      const pos = found ? positionAt(map, time + 5e-3) : null;
      const counting = state?.count !== void 0;
      const big = $("countBig");
      big.hidden = !counting;
      if (counting) setText(big, String(state.count));
      const wanted = s.speed;
      const preparing = !!state && state.playing && Math.abs(state.wanted - state.rate) > 1e-6;
      const key = `${pos?.bar}|${wanted}|${preparing}|${found}|${s.prefs.lang}|${map?.beats.length}`;
      if (key !== this.bpmKey) {
        this.bpmKey = key;
        this.paintPresets(wanted);
        const bpm = found ? localBpm(map, time) * (wanted / 100) : 0;
        setText($("bpm"), bpm ? String(Math.round(bpm)) : "–");
        setText($("pct"), preparing ? t("speedPreparing", wanted) : `${wanted}%`);
        $("bTempo").classList.toggle("busy", preparing);
        $("bTempo").setAttribute("aria-label", t("speedOpen", wanted, Math.round(bpm)));
      }
      const now = $("now");
      const name = $("secName");
      const next = $("secNext");
      if (!map || !found) {
        setText(name, "");
        setText(next, song && s.status.kind === "ready" ? t("noBeatShort") : "");
        setText($("barBeat"), "–");
        setText($("barWord"), t("barWord"));
        this.pads.show(map?.bpb ?? 4, -1);
        $("pads").classList.remove("fill", "silent");
        now.classList.remove("fillnow", "soon", "unsure");
        return;
      }
      const n = Math.max(map.first, pos.n);
      const i = sectionIndexAt(map, n);
      const part = map.sections[i];
      setText(name, shownName(part));
      now.style.setProperty("--sec", `var(${sectionVar(part.label)})`);
      const start2 = boundaryTime(map, part.startBeat);
      const end = i === map.sections.length - 1 ? map.duration : timeOfBeat(map, part.endBeat);
      this.map.progress(i, (time - start2) / Math.max(0.1, end - start2));
      const L = s.loop;
      const inLoop = !!L && n >= L.from && n < L.to;
      const barNow = barIndexOf(map, n);
      const barsUntil = (beat) => Math.max(1, barIndexOf(map, beat - 1) - barNow + 1);
      const nextPart = map.sections[i + 1];
      const change = nextPart && (!inLoop || part.endBeat < L.to) ? nextPart : void 0;
      const silent = !!state?.playing && !!L && isSilentBar(map, loopTimes(map, L), state.pass, time, s.prefs.silentEvery);
      let line;
      let fill = false;
      let soon = false;
      if (counting) line = t("countingIn");
      else if (silent) line = t("yourClock");
      else if (!pos.bar) line = t("getReady");
      else if (change) {
        const left = barsUntil(part.endBeat);
        const to = shownName(change);
        fill = left === 1 && !!state?.playing;
        soon = left <= 2;
        line = fill ? t("nextNow", to) : left === 1 ? t("nextInOne", to) : t("nextIn", to, left);
      } else if (inLoop) {
        const left = barsUntil(L.to);
        line = left === 1 ? t("loopLeftOne") : t("loopLeft", left);
      } else {
        const left = barsUntil(part.endBeat);
        line = left === 1 ? t("barsLeftOne") : t("barsLeft", left);
      }
      setText(next, line);
      const counted = fill && !counting && !!pos.beat;
      const at = n - map.first;
      const unsure = !counted && unsureRuns(map).some(([a, z]) => at >= a && at < z);
      setText($("barBeat"), counted ? String(pos.bpb - pos.beat + 1) : pos.bar ? `${pos.bar}.${pos.beat}` : "–");
      setText($("barWord"), t(counted ? "fillWord" : unsure ? "unsure" : "barWord"));
      now.classList.toggle("counting", counted);
      now.classList.toggle("unsure", unsure);
      now.classList.toggle("fillnow", fill);
      now.classList.toggle("soon", soon);
      const pads = $("pads");
      pads.classList.toggle("fill", fill);
      pads.classList.toggle("silent", silent);
      const lit = counting ? state.count - 1 : pos.beat ? pos.beat - 1 : -1;
      this.pads.show(counting ? bpbAt(map, time) : pos.bpb, lit);
      if (state?.playing && part.label && this.lastAnnounced !== `${i}`) {
        this.lastAnnounced = `${i}`;
        announce(shownName(part));
      }
    }
  };

  // src/ui/sheets.ts
  var LABELS = ["Intro", "Verse", "Pre-chorus", "Chorus", "Bridge", "Break", "Solo", "Outro", "Song"];
  var dialog = (id) => $(id);
  function seg(label, value, options, pick) {
    return h(
      "div",
      { class: "field", role: "group", "aria-label": label },
      h("span", {}, label),
      h(
        "div",
        { class: "seg" },
        ...options.map(
          ([v, text3]) => h("button", { type: "button", "aria-pressed": String(v === value), "data-v": String(v), onclick: () => pick(v) }, text3)
        )
      )
    );
  }
  function slider(label, value, min, max, step, show, set) {
    const out = h("output", {}, show(value));
    const input = h("input", { type: "range", min, max, step, value, "aria-label": label });
    const paint = () => input.style.setProperty("--fill", `${(+input.value - min) / (max - min) * 100}%`);
    paint();
    input.oninput = () => {
      out.textContent = show(+input.value);
      paint();
      set(+input.value);
    };
    return h("div", { class: "field" }, h("span", {}, label, out), input);
  }
  function rebuild(root, ...children) {
    const all = () => Array.from(root.querySelectorAll("button, input, select"));
    const at = all().indexOf(document.activeElement);
    const body = root.closest(".sheetbody");
    const top = body?.scrollTop ?? 0;
    root.replaceChildren(...children);
    if (at >= 0) all()[at]?.focus({ preventScroll: true });
    if (body) body.scrollTop = top;
  }
  var Sheets = class {
    constructor(session, stageLayout, openClimb, canShare, shareChanged) {
      this.session = session;
      this.stageLayout = stageLayout;
      this.canShare = canShare;
      this.shareChanged = shareChanged;
      $("bClimbOpen").onclick = openClimb;
      $("bClimbOpen2").onclick = openClimb;
      for (const id of ["dSongs", "dSpeed", "dSections", "dSettings", "dMe", "dSay", "dCard"]) {
        const d = dialog(id);
        d.addEventListener("click", (e) => {
          if (e.target === d || e.target.closest("[data-close]")) d.close();
        });
      }
      const speed = $("speed2");
      speed.oninput = () => this.speedReadout(+speed.value);
      speed.onchange = () => {
        this.session.setSpeed(+speed.value);
        this.renderSpeed();
      };
      $("presets2").replaceChildren(
        ...PRESETS.map(
          (p) => h("button", { type: "button", "data-speed": p, onclick: () => (this.session.setSpeed(p), this.renderSpeed()) }, `${p}%`)
        )
      );
      $("bSplit").onclick = () => this.split();
      $("bPartUndo").onclick = () => {
        this.partMsg = "";
        this.session.undo();
        this.renderSections();
      };
    }
    partMsg = "";
    /** A slider in the settings: replacing it under the finger would end the drag. */
    held = false;
    sliding = false;
    missed = false;
    /** The time signature last shown, kept in place while the song is loaded again. */
    meter = null;
    render() {
      if (dialog("dSections").open) this.renderSections();
      if (dialog("dSettings").open) this.renderSettings();
      if (dialog("dSpeed").open) this.renderSpeed();
      this.renderSideCard();
    }
    /* ---------- Speed ---------- */
    openSpeed() {
      this.renderSpeed();
      dialog("dSpeed").showModal();
    }
    speedReadout(pct) {
      const map = this.session.song?.map;
      const time = this.session.player?.state().t ?? 0;
      setText($("speedBig"), `${pct}%`);
      const bpm = map?.found ? Math.round(localBpmAt(map, time) * (pct / 100)) : 0;
      setText($("speedBigSub"), bpm ? `${bpm} ${t("bpm")}` : "");
      $("speed2").style.setProperty("--fill", `${(pct - 50) / 75 * 100}%`);
      for (const b of $("presets2").children) b.setAttribute("aria-pressed", String(+b.dataset.speed === pct));
    }
    renderSpeed() {
      $("speed2").value = String(this.session.speed);
      this.speedReadout(this.session.speed);
    }
    /* ---------- Loop and parts ---------- */
    openSections() {
      this.partMsg = "";
      this.renderSections();
      dialog("dSections").showModal();
    }
    loopControls() {
      const s = this.session;
      const map = s.song?.map;
      const set = (change) => {
        s.setPrefs(change);
        this.render();
      };
      const time = s.player?.state().t ?? 0;
      const bars = (n) => {
        return map?.bars.length ? barBeats(map, time, n) : null;
      };
      const which = [1, 2, 4].find((n) => {
        const i = s.loop && map ? barIndexOf(map, s.loop.from) : -1;
        const last = s.loop && map ? barIndexOf(map, s.loop.to - 1) : -1;
        return i >= 0 && last - i + 1 === n && !s.loopParts();
      });
      return [
        seg(t("loopNext"), which ?? 0, [[1, t("oneBar")], [2, t("twoBars")], [4, t("fourBars")]], (n) => {
          s.setLoop(which === n ? null : bars(n));
          this.render();
        }),
        seg(t("leadIn"), s.prefs.leadIn, [[0, t("off")], [1, t("oneBar")], [2, t("twoBars")]], (leadIn) => set({ leadIn })),
        seg(t("playOnce"), s.prefs.repeat, [[true, t("repeat")], [false, t("stop")]], (repeat) => set({ repeat })),
        seg(
          t("silentBar"),
          s.prefs.silentEvery,
          [[0, t("off")], [4, t("oneIn4")], [2, t("oneIn2")]],
          (silentEvery) => set({ silentEvery })
        )
      ];
    }
    /** On a wide screen the loop options live beside the practice screen. */
    renderSideCard() {
      const card = $("sideLoop");
      if (!card.offsetParent) return;
      rebuild(card, ...this.loopControls());
    }
    renderSections() {
      const s = this.session;
      const song = s.song;
      const map = song?.map;
      rebuild($("loopOptions"), ...this.loopControls(), h("p", { class: "note" }, t("silentHint")));
      $("loopOptions").style.cssText = "display:flex;flex-direction:column;gap:10px";
      const list2 = $("partList");
      if (!song || !map?.found) {
        list2.replaceChildren();
        $("bSplit").disabled = true;
        setText($("bSplit"), t("noBeatShort"));
        return;
      }
      const time = s.player?.state().t ?? 0;
      const here = sectionIndexAt(map, Math.max(map.first, nearestBeat(map, time + 0.02)));
      const apply = (next) => {
        this.partMsg = next ? "" : t("moveNoRoom");
        if (next) s.setFixes(next);
        this.renderSections();
      };
      rebuild(
        list2,
        ...map.sections.map((part, i) => {
          const first = Math.max(1, barIndexOf(map, part.startBeat) + 1);
          const bars = barsIn(map, part);
          const select = h(
            "select",
            {
              "aria-label": t("partName", i + 1),
              onchange: (e) => {
                s.setFixes(renameSection(s.song.map, s.song.fixes, i, e.target.value));
                this.renderSections();
              }
            },
            ...part.conf < 0.6 || !LABELS.includes(part.label) ? [h("option", { value: part.label, selected: true }, shownName(part))] : [],
            ...LABELS.map((l) => h("option", { value: l, selected: part.conf >= 0.6 && l === part.label }, t(l)))
          );
          const row = h(
            "li",
            { class: i === here ? "partrow cur" : "partrow", style: `--sec: var(${sectionVar(part.label)})` },
            h("div", { class: "parthead" }, select, h("span", { class: "bars" }, bars > 1 ? t("partBars", first, first + bars - 1) : t("partBarOne", first)))
          );
          if (i > 0) {
            const move = (label, short, name, to, before) => {
              const b = h("button", { type: "button", class: "btn", "aria-label": `${t("startLabel")}: ${t(label)}`, onclick: () => apply(moveSectionStart(s.song.map, s.song.fixes, i, to())) });
              if (before) b.append(icon(name), short);
              else b.append(short, icon(name));
              return b;
            };
            const edit = h(
              "div",
              { class: "partedit", role: "group", "aria-label": t("editPart", i + 1) },
              move("barEarlier", t("barShort"), "left", () => barStep(s.song.map, part.startBeat, -1), true),
              move("beatEarlier", t("beatShort"), "left", () => part.startBeat - 1, true),
              move("beatLater", t("beatShort"), "right", () => part.startBeat + 1, false),
              move("barLater", t("barShort"), "right", () => barStep(s.song.map, part.startBeat, 1), false)
            );
            edit.append(
              h("button", { type: "button", class: "btn full", onclick: () => apply(mergeSection(s.song.map, s.song.fixes, i)) }, t("merge"))
            );
            if (i === here) row.append(edit);
            else {
              const more = h("button", { type: "button", class: "btn", "aria-expanded": "false", "aria-label": `${t("startLabel")}: ${t("editPart", i + 1)}` }, t("startLabel"));
              more.onclick = () => {
                more.replaceWith(edit);
                edit.querySelector("button")?.focus();
              };
              row.firstElementChild.append(more);
            }
          }
          return row;
        })
      );
      const bar = barIndexOf(map, nearestBarBeat(map, time)) + 1;
      $("bSplit").disabled = false;
      setText($("bSplit"), t("split", Math.max(1, bar)));
      $("bPartUndo").disabled = !song.history.size;
      setText($("partMsg"), this.partMsg);
    }
    split() {
      const s = this.session;
      const song = s.song;
      if (!song?.map.found) return;
      const result = splitSection(song.map, song.fixes, nearestBarBeat(song.map, s.player?.state().t ?? 0));
      this.partMsg = result ? "" : t("splitNoRoom");
      if (result) s.setFixes(result.fixes);
      this.renderSections();
    }
    /* ---------- Settings ---------- */
    openSettings() {
      this.held = this.missed = false;
      this.renderSettings();
      dialog("dSettings").showModal();
    }
    /** A slider shows its own value, so moving it redraws nothing. */
    settingsSlider(label, value, min, max, show, save) {
      const field = slider(label, value, min, max, 5, show, (v) => {
        this.sliding = true;
        try {
          save(v);
        } finally {
          this.sliding = false;
        }
      });
      field.addEventListener("pointerdown", (e) => {
        const input = e.target;
        if (!(input instanceof HTMLInputElement)) return;
        this.held = true;
        const before = input.value;
        const gone = new AbortController();
        const release = (end) => {
          if (end.pointerId !== e.pointerId) return;
          gone.abort();
          this.held = false;
          if (end.type === "pointercancel" && input.value !== before) {
            input.value = before;
            input.dispatchEvent(new Event("input"));
          }
          if (this.missed) this.renderSettings();
        };
        for (const type of ["pointerup", "pointercancel"]) window.addEventListener(type, release, { signal: gone.signal });
      });
      return field;
    }
    renderSettings() {
      if (this.sliding) return;
      this.missed = this.held;
      if (this.held) return;
      const s = this.session;
      const p = s.prefs;
      const set = (change) => {
        s.setPrefs(change);
        this.renderSettings();
      };
      const onOff = (label, value, change) => seg(label, value, [[false, t("off")], [true, t("on")]], change);
      const song = s.song;
      const map = song?.map;
      if (song && map?.found) this.meter = { bpb: map.bpb, two: map.bpb === 2 || mainMeter(song.analysis) === 2 };
      else if (song || s.status.kind === "error") this.meter = null;
      const meter = this.meter;
      rebuild(
        $("settingsBody"),
        seg(t("language"), p.lang, [["en", "English"], ["hu", "Magyar"]], (lang2) => {
          setLang(lang2);
          set({ lang: lang2 });
        }),
        seg(t("look"), p.theme, [["light", t("lookLight")], ["stage", t("lookStage")]], (theme) => set({ theme })),
        seg(t("stageView"), p.stage, [["auto", t("auto")], ["on", t("on")], ["off", t("off")]], (stage) => {
          set({ stage });
          this.stageLayout();
        }),
        ...this.canShare() ? [
          h(
            "div",
            { class: "field", role: "group", "aria-label": t("shareSetting") },
            h("span", {}, t("shareSetting")),
            h(
              "div",
              { class: "seg" },
              ...[[false, "off"], [true, "on"]].map(
                ([v, label]) => h("button", { type: "button", "aria-pressed": String(p.share === v), "data-share": String(v), onclick: () => (set({ share: v }), this.shareChanged()) }, t(label))
              )
            )
          ),
          h("p", { class: "note" }, t("shareHint"))
        ] : [],
        h("h3", {}, t("metronome")),
        seg(t("subdivision"), p.sub, [[1, "1"], [2, "2"], [3, "3"], [4, "4"]], (sub) => set({ sub })),
        onOff(t("accent"), p.accent, (accent) => set({ accent })),
        this.settingsSlider(t("clickVolume"), Math.round(p.volume * 100), 0, 100, (v) => `${v}%`, (v) => s.setPrefs({ volume: v / 100 })),
        this.settingsSlider(t("clickTiming"), p.offset, -150, 150, (v) => t("ms", v > 0 ? `+${v}` : v), (offset) => s.setPrefs({ offset })),
        h("p", { class: "note" }, t("clickTimingHint")),
        seg(
          t("countInLength"),
          p.countBars,
          [[1, t("oneBar")], [2, t("twoBars")]],
          (countBars) => set({ countBars, countIn: p.countIn ? countBars : 0 })
        ),
        onOff(t("countEvery"), p.countEvery, (countEvery) => set({ countEvery, countIn: countEvery ? p.countBars : p.countIn })),
        ...meter ? [
          seg(t("timeSig"), meter.bpb, [
            // Two beats to the bar is offered only where the song was heard that way.
            ...meter.two ? [[2, "2/4"]] : [],
            [3, "3/4"],
            [4, "4/4"],
            [6, "6/8"]
          ], (bpb) => {
            if (!song) return;
            s.setFixes(setBpbOf(song.fixes, bpb, song.analysis));
            this.renderSettings();
          })
        ] : [],
        onOff(t("fillCue"), p.fillCue, (fillCue) => set({ fillCue })),
        h("p", { class: "note" }, t("fillCueHint")),
        seg(t("waveBars"), p.waveBars, [[0, t("auto")], [2, "2"], [4, "4"], [8, "8"]], (waveBars) => set({ waveBars })),
        onOff(t("basicToggle"), p.basicSound, (basicSound) => set({ basicSound })),
        onOff(t("shortcuts"), p.shortcuts, (shortcuts) => set({ shortcuts })),
        h("p", { class: "note" }, t("shortcutList")),
        h(
          "button",
          {
            type: "button",
            class: "btn",
            disabled: !song,
            onclick: async () => {
              if (!await ask(t("detectAsk"), "detectAgain")) return;
              dialog("dSettings").close();
              void s.detectAgain();
            }
          },
          t("detectAgain")
        ),
        ...this.giftSettings(),
        h("p", { class: "note about" }, `${t("about")} (${song?.analysis.version ?? ""})`),
        h("h3", {}, t("credits")),
        h("p", { class: "note" }, t("creditsText")),
        h("details", { class: "licences" }, h("summary", {}, t("licences")), h("pre", {}, 'Groove Lab 2: credits and licences\n\nBeat finding network: Beat This! ("small0" checkpoint)\n  by CPJKU, JKU Linz, Austria\n  https://github.com/CPJKU/beat_this\n  F. Foscarin, J. Schlueter, G. Widmer, "Beat this! Accurate beat tracking without DBN postprocessing", ISMIR 2024.\n  Converted to 16 bit floats for this engine; otherwise unchanged.\n  MIT licence:\n\n  Copyright (c) 2024 Institute of Computational Perception, JKU Linz, Austria\n\nNetwork runtime: rten 0.24, by Robert Knight and contributors (MIT or Apache 2.0)\n  https://github.com/robertknight/rten\n  Used here under the MIT licence.\n\nFourier transforms (MIT)\n  realfft: Copyright (c) 2020 Henrik Enquist and RealFFT contributors\n  rustfft: Copyright (c) 2015 The RustFFT Developers\n\nAlso compiled into the engine, used under the MIT licence:\n  num-complex, num-integer, num-traits: Copyright (c) 2014 The Rust Project Developers\n  rayon: Copyright (c) 2010 The Rust Project Developers\n  crossbeam: Copyright (c) 2019 The Crossbeam Project Developers\n  either: Copyright (c) 2015; libc: Copyright (c) The Rust Project Developers\n  smallvec: Copyright (c) 2018 The Servo Project Developers\n  strength_reduce: Copyright (c) 2015 The RustFFT Developers\n  transpose: Copyright (c) 2022 The transpose Developers\n  primal-check: Copyright (c) 2014 Huon Wilson\n  num_cpus: Copyright (c) 2015-2025 Sean McArthur\n  typeid: by David Tolnay\n\nThe MIT licence\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.\n'))
      );
    }
    /** Only in the family's web app: the Christmas welcome and signing out. */
    giftSettings() {
      const gift = welcome();
      if (!gift) return [];
      const leave = (run2) => () => {
        dialog("dSettings").close();
        run2();
      };
      return [
        h("h3", {}, t("christmas")),
        seg(t("welcomeOnStart"), gift.isOn(), [[false, t("off")], [true, t("on")]], (on) => {
          gift.setOn(on);
          this.renderSettings();
        }),
        h("button", { type: "button", class: "btn", id: "bWelcome", onclick: leave(() => (this.session.player?.pause(), gift.show())) }, t("welcomeShow")),
        h("button", { type: "button", class: "btn", id: "bSignOut", onclick: leave(() => gift.lock()) }, t("signOut"))
      ];
    }
  };

  // src/cloud/songinfo.ts
  var SERVER = "Spotify";
  var obj = (v) => v && typeof v === "object" ? v : {};
  var str = (v, n = 300) => typeof v === "string" ? v.slice(0, n) : "";
  var list = (v, n) => Array.isArray(v) ? v.slice(0, n) : [];
  var num3 = (v, lo, hi) => typeof v === "number" && v >= lo && v <= hi ? v : 0;
  function readCard(value) {
    const c = obj(value);
    if (!str(c.title)) return null;
    const drummer = obj(c.drummer);
    const groove = obj(c.groove);
    const tempo = obj(c.tempo);
    return {
      title: str(c.title, 200),
      artist: str(c.artist, 200),
      album: str(c.album, 200),
      url: safeUrl(c.url),
      year: num3(c.year, 1800, 2200),
      genre: str(c.genre, 60),
      drummer: { name: str(drummer.name, 80), about: str(drummer.about) },
      funFacts: list(c.funFacts, 4).map((f) => str(f)).filter(Boolean),
      groove: {
        summary: str(groove.summary, 400),
        techniques: list(groove.techniques, 6).map((x) => str(x, 40)).filter(Boolean),
        difficulty: Math.round(num3(groove.difficulty, 1, 5)),
        difficultyNote: str(groove.difficultyNote, 200)
      },
      tempo: { bpm: num3(tempo.bpm, 30, 300), timeSignature: str(tempo.timeSignature, 8) || "4/4" },
      plan: list(c.plan ?? c.practicePlan, 5).map(obj).map((s) => ({ title: str(s.title, 100), section: str(s.section, 40), speed: Math.round(num3(s.speed, 50, 125)) || 100, tip: str(s.tip, 200) })).filter((s) => s.title),
      learnNext: list(c.learnNext, 5).map(obj).map((s) => ({ title: str(s.title, 120), artist: str(s.artist, 120), why: str(s.why, 160), url: safeUrl(s.url) })).filter((s) => s.title),
      confidence: c.confidence === "high" || c.confidence === "medium" ? c.confidence : "low",
      detailed: c.detailed === true
    };
  }
  var emptyCard = (title, artist, album = "", url = "") => readCard({ title, artist, album, url });
  var cleanName = (n) => String(n || "").replace(/\.[a-z0-9]{2,4}$/i, "").replace(/_+/g, " ").replace(/\[[^\]]*\]|\([^)]*\)/g, " ").replace(/\b(official|audio|video|lyrics?|hq|hd|remaster(ed)?|full song|mp3|\d{2,3}\s*bpm|track\s*\d+)\b/gi, " ").replace(/^\s*\d+[\s.\-_]+/, "").replace(/\s+/g, " ").trim().replace(/\s\d{4,}$/, "");
  async function spotify(mcp, tool, input) {
    return payloadOf(await mcp.callTool(SERVER, tool, input, { cache: false })) ?? {};
  }
  async function search(mcp, query, duration, limit = 6) {
    const p = await spotify(mcp, "search", { prompt: `track ${query}`, language: "en-US", limit });
    return list(p.entities, 20).map(obj).filter((e) => str(e.uri).startsWith("spotify:track:")).map((e) => ({
      name: str(e.name, 200),
      artist: list(e.creators, 5).map((c) => str(obj(c).name, 80)).filter(Boolean).join(", "),
      album: str(obj(e.parent).name, 200),
      url: safeUrl(e.url),
      duration: num3(Number(obj(e.playback).duration_ms), 0, 4e7) / 1e3
    })).sort((a, b) => Math.abs(a.duration - duration) - Math.abs(b.duration - duration));
  }
  async function describe(sample, card, heard) {
    const length = `${Math.floor(heard.duration / 60)}:${String(Math.round(heard.duration % 60)).padStart(2, "0")}`;
    const prompt = `You help an 11-year-old drummer learn songs on drums. Song: ${JSON.stringify(card.title)} by ${JSON.stringify(card.artist)}${card.album ? ` (album: ${JSON.stringify(card.album)})` : ""}.
Our app detected ${heard.bpm.toFixed(1)} BPM in ${heard.bpb}/4, length ${length}, sections: ${heard.sections.join(", ")}.
Write every text value in ${document.documentElement.lang === "hu" ? "Hungarian" : "English"}.
From your own knowledge, reply with JSON only:
{"year":number|null,"genre":string,"drummer":{"name":string,"about":string (1-2 sentences on style or kit)},"funFacts":[2-3 short kid-friendly facts about the song or recording],
"groove":{"summary":string (the main beat in plain words),"techniques":[short names, e.g. "ghost notes"],"difficulty":1-5,"difficultyNote":string},
"tempo":{"bpm":number|null,"timeSignature":"4/4"},
"practicePlan":[3-4 steps {"title":string,"section":one of ${JSON.stringify([...new Set(heard.labels)])},"speed":50-100,"tip":string}],
"learnNext":[4 songs {"title":string,"artist":string,"why":string (short)} at a similar level],
"confidence":"high"|"medium"|"low"}
Use "low" confidence and null values when you don't really know the song. Never include lyrics.`;
    const d = obj(await sample.json(prompt, { modelTier: "default" }));
    return readCard({ ...d, plan: d.practicePlan, title: card.title, artist: card.artist, album: card.album, url: card.url, detailed: true });
  }
  async function linkNext(mcp, card) {
    const learnNext = card.learnNext.map((n) => ({ ...n }));
    for (const it of learnNext) {
      if (it.url) continue;
      try {
        it.url = (await search(mcp, `${it.title} ${it.artist}`, 0, 1))[0]?.url ?? "";
      } catch {
        break;
      }
    }
    return { ...card, learnNext };
  }
  async function playlist(mcp, card) {
    const songs = card.learnNext.map((n) => `${n.title} by ${n.artist}`).join(", ");
    const p = await spotify(mcp, "generate_playlist", {
      prompt: `Create a drum practice playlist with ${card.title} by ${card.artist}, ${songs}`,
      language: "en-US"
    });
    const txt = JSON.stringify(p);
    return { url: safeUrl(/https:\/\/open\.spotify\.com\/playlist\/[^"\\\s]+/.exec(txt)?.[0]), premium: /PREMIUM|NOT_SUBSCRIBED/i.test(txt) };
  }
  function sheetLinks(title, artist) {
    const q = [title, artist].filter(Boolean).join(" ");
    const enc = encodeURIComponent;
    return [
      { key: "linkTab", url: `https://www.songsterr.com/?pattern=${enc(q)}` },
      { key: "linkSheets", url: `https://www.musicnotes.com/search/go?w=${enc(`${q} drums`)}` },
      { key: "linkLessons", url: `https://www.youtube.com/results?search_query=${enc(`${q} drum lesson`)}` }
    ];
  }
  function tempoCheck(card, detected, bpb) {
    const k = card.tempo.bpm;
    if (!k || !detected) return null;
    const best = [1, 2, 0.5].map((factor2) => ({ factor: factor2, off: Math.abs(detected - k * factor2) / (k * factor2) })).sort((a, b) => a.off - b.off)[0];
    const sig = card.tempo.timeSignature.startsWith("3") ? "3/4" : "4/4";
    const sigBad = sig === "3/4" !== (bpb === 3);
    if (best.off <= 0.03 && best.factor === 1 && !sigBad) return { ok: true, bpm: k, sig };
    const factor = best.off <= 0.08 ? best.factor : 1;
    return { ok: false, bpm: k, sig, factor, useBpm: best.off > 0.03 || factor !== 1, useSig: sigBad ? sig === "3/4" ? 3 : 4 : 0 };
  }

  // src/ui/card.ts
  var link = (url, text3) => h("a", { class: "lnk", href: url, target: "_blank", rel: "noopener noreferrer" }, text3, icon("out"));
  var CardSheet = class {
    constructor(session, store, sync) {
      this.session = session;
      this.store = store;
      this.sync = sync;
      $("altFile").onchange = () => void this.altPicked();
    }
    state = null;
    mcp = null;
    sample = null;
    adding = false;
    /** How long the undo stack was right after "Use N BPM", to offer Undo there. */
    tempoUndo = null;
    get dialog() {
      return $("dCard");
    }
    async prepare() {
      [this.mcp, this.sample] = await Promise.all([capability("mcp"), capability("sample")]);
      this.render();
    }
    /** `typed`: what the player said the song is. */
    async open(typed = "") {
      const rec = this.session.song?.record;
      if (!rec) return;
      if (this.state?.id !== rec.id) this.state = { id: rec.id, card: null, matches: null, phase: "idle", error: "", playlist: null };
      const st = this.state;
      if (!this.dialog.open) this.dialog.showModal();
      st.card = readCard((await this.store.meta(rec.id)).card);
      this.render();
      if (rec.id !== DEMO_ID && (typed || !st.card && !st.matches)) void this.find(typed);
    }
    /** The card changed on another device. */
    async refresh(id) {
      if (this.state?.id !== id || this.state.phase !== "idle") return;
      this.state.card = readCard((await this.store.meta(id)).card);
      this.render();
    }
    async find(typed) {
      const st = this.state;
      const rec = this.session.song?.record;
      if (!rec || !this.mcp) return;
      const q = typed || (rec.artist ? `${rec.title} ${rec.artist}` : cleanName(rec.title));
      if (!q) return;
      st.phase = "searching";
      st.error = "";
      if (typed) st.card = null;
      this.render();
      try {
        st.matches = await search(this.mcp, q, rec.duration);
      } catch (e) {
        st.matches = [];
        st.error = "cardNoSpotify";
        if (["not_granted", "capability_disabled", "capability_removed", "server_not_connected", "server_not_found"].includes(errorCode(e))) this.mcp = null;
      }
      st.phase = "idle";
      this.render();
    }
    async confirm(card) {
      const st = this.state;
      st.card = card;
      st.error = "";
      await this.session.rename(st.id, card.title, card.artist);
      await this.sync.saveCard(st.id, card);
      this.render();
      await this.details();
    }
    async details() {
      const st = this.state;
      const song = this.session.song;
      if (!this.sample || !st.card || !song || song.record.id !== st.id) return this.render();
      const map = song.map;
      st.phase = "loading";
      st.error = "";
      this.render();
      try {
        let card = await describe(this.sample, st.card, {
          bpm: map.found ? medianBpm(map) : 0,
          bpb: map.bpb,
          duration: song.record.duration,
          sections: map.sections.map((x) => sectionName(x.label, false)),
          labels: map.sections.map((x) => x.label)
        });
        st.card = card;
        st.phase = "idle";
        await this.sync.saveCard(st.id, card);
        this.render();
        if (this.mcp) {
          card = await linkNext(this.mcp, card);
          if (this.state === st && st.card?.title === card.title) {
            st.card = card;
            await this.sync.saveCard(st.id, card);
          }
        }
      } catch (e) {
        console.warn(e);
        const code = errorCode(e);
        if (code === "not_granted" || code === "sampling_disabled" || code === "capability_disabled" || code === "capability_removed") this.sample = null;
        else st.error = code === "rate_limited" ? "cardBusy" : "cardFail";
        st.phase = "idle";
      }
      this.render();
    }
    /** A beat fixed by hand is only ever halved or doubled, which keeps it. */
    tempoButton(check) {
      const { fixes } = this.session.song;
      let label = t("useBpm", check.bpm);
      if (fixes.anchors.length) {
        const next = check.factor === 2 ? fixes.factor / 2 : check.factor === 0.5 ? fixes.factor * 2 : 0;
        if (next !== 0.5 && next !== 1 && next !== 2) return false;
        label = t(check.factor === 2 ? "halfTime" : "doubleTime");
      }
      return h("button", { type: "button", class: "btn grow", onclick: () => this.useBpm(check) }, label);
    }
    /** Make the beat grid run at the song's usual tempo. */
    useBpm(check) {
      const s = this.session.song;
      if (!s) return;
      let fixes = s.fixes;
      const next = check.factor === 2 ? fixes.factor / 2 : check.factor === 0.5 ? fixes.factor * 2 : 0;
      if (next === 0.5 || next === 1 || next === 2) fixes = setFactor(s.analysis, fixes, next);
      else {
        const map = s.map;
        const out = { factor: 1, period: 60 / check.bpm, anchors: fixes.anchors.slice(0, 1) };
        if (fixes.bpb !== void 0) out.bpb = fixes.bpb;
        if (fixes.sections) {
          const grid = applyFixes(s.analysis, out);
          const starts = fixes.sections.map((x) => nearestBeat(grid, timeOfBeat(map, x.startBeat)));
          const end = nearestBeat(grid, map.duration);
          out.sections = fixes.sections.map((x, i) => ({ label: x.label, startBeat: starts[i], endBeat: starts[i + 1] ?? end }));
        }
        fixes = out;
      }
      this.session.setFixes(fixes, true, false, true);
      this.tempoUndo = { id: s.record.id, size: s.history.size };
      this.render();
    }
    practise(step) {
      const s = this.session;
      const map = s.song?.map;
      this.dialog.close();
      s.setSpeed(step.speed);
      s.setPrefs({ repeat: true, leadIn: 2 });
      const part = map?.sections.find((x) => x.label === step.section);
      if (part && map) {
        s.setLoop({ from: part.startBeat, to: part.endBeat });
        s.seek(timeOfBeat(map, part.startBeat));
        if (!s.player?.playing) void s.togglePlay();
      }
      toast(`${step.title} · ${s.speed}%`);
    }
    async altPicked() {
      const input = $("altFile");
      const file = input.files?.[0];
      input.value = "";
      if (!file) return;
      this.adding = true;
      this.render();
      const ok = await this.session.addAlt(file);
      this.adding = false;
      this.render();
      const alt = this.session.song?.record.alt;
      if (ok && alt) {
        const diff = Math.abs(alt.duration - (this.session.song?.record.duration ?? 0));
        toast(diff > 1.5 ? t("altLonger", diff.toFixed(1)) : t(alt.sure ? "altAligned" : "altUnsure"), void 0, 6e3);
      }
    }
    render() {
      const s = this.session;
      const rec = s.song?.record;
      const st = this.state;
      if (!this.dialog.open || !rec || !st || st.id !== rec.id) return;
      const body = $("cardBody");
      const scroll = body.scrollTop;
      const nodes = [];
      if (rec.id === DEMO_ID) nodes.push(h("p", { class: "note" }, t("ownOnly")));
      else {
        nodes.push(this.head());
        if (st.phase === "searching") nodes.push(this.busy("cardSearching"));
        else if (!st.card) nodes.push(...this.choose());
        else nodes.push(...this.details_());
        nodes.push(...this.drumless(), ...this.sheetsLinks());
      }
      body.replaceChildren(...nodes.filter((n) => !!n));
      body.scrollTop = scroll;
    }
    busy(key) {
      return h("p", { class: "note busy", role: "status" }, h("i", { class: "spin", "aria-hidden": "true" }), t(key));
    }
    head() {
      const rec = this.session.song.record;
      const card = this.state.card;
      let pic = h("span", { class: "cover big", "aria-hidden": "true" }, rec.title.slice(0, 1).toUpperCase());
      if (rec.cover) {
        const img = h("img", { src: URL.createObjectURL(rec.cover), alt: "" });
        img.onload = () => URL.revokeObjectURL(img.src);
        pic = h("span", { class: "cover big" }, img);
      }
      return h(
        "div",
        { class: "cardhead" },
        pic,
        h(
          "div",
          {},
          h("h3", { class: "first" }, rec.title),
          h("p", { class: "note" }, [rec.artist, card?.album, card?.year || "", rec.duration ? formatTime(rec.duration) : ""].filter(Boolean).join(" · ")),
          card?.url ? h("p", {}, link(card.url, t("openSpotify"))) : false
        )
      );
    }
    choose() {
      const st = this.state;
      const rec = this.session.song.record;
      const out = [h("h3", {}, t("cardWhich"))];
      if (st.error) out.push(h("p", { class: "note warn" }, t(st.error)));
      else if (st.matches?.length) out.push(h("p", { class: "note" }, t("cardMatches")));
      if (st.matches?.length)
        out.push(
          h(
            "ul",
            { class: "songlist" },
            ...st.matches.slice(0, 5).map(
              (m) => h(
                "li",
                {},
                h(
                  "button",
                  { type: "button", class: "song", onclick: () => void this.confirm(emptyCard(m.name, m.artist, m.album, m.url)) },
                  h(
                    "span",
                    { class: "info" },
                    h("b", {}, m.name),
                    h(
                      "small",
                      {},
                      [m.artist, m.album, formatTime(m.duration), Math.abs(m.duration - rec.duration) < 3 ? t("sameLength") : ""].filter(Boolean).join(" · ")
                    )
                  )
                )
              )
            )
          )
        );
      const input = h("input", { class: "text", type: "search", "aria-label": t("cardType"), placeholder: t("cardType"), autocomplete: "off" });
      const typed = () => {
        const [title, artist] = input.value.trim().split(/\s+by\s+|\s+-\s+/i);
        if (title) void this.confirm(emptyCard(title, artist ?? rec.artist));
      };
      out.push(
        h(
          "form",
          {
            class: "row",
            onsubmit: (e) => {
              e.preventDefault();
              if (!input.value.trim()) return;
              if (this.mcp) void this.find(input.value.trim());
              else typed();
            }
          },
          input,
          h("button", { type: "submit", class: "btn" }, t(this.mcp ? "search" : "save"))
        )
      );
      if (this.mcp) out.push(h("button", { type: "button", class: "btn", onclick: typed }, t("useTyped")));
      return out;
    }
    details_() {
      const st = this.state;
      const card = st.card;
      const s = this.session;
      const map = s.song.map;
      const out = [];
      const check = map.found ? tempoCheck(card, localBpm(map, map.duration / 2), map.bpb) : null;
      if (this.tempoUndo && this.tempoUndo.id === st.id && this.tempoUndo.size === s.song.history.size)
        out.push(
          h("button", {
            type: "button",
            class: "btn",
            onclick: () => {
              this.tempoUndo = null;
              s.undo();
              this.render();
            }
          }, t("undo"))
        );
      if (check?.ok) out.push(h("p", { class: "box ok" }, icon("check"), h("span", {}, t("tempoOk", check.bpm, check.sig))));
      else if (check) {
        out.push(
          h(
            "div",
            { class: "box warn" },
            h("p", {}, t("tempoOff", check.bpm, check.sig, Math.round(localBpm(map, map.duration / 2)), map.bpb)),
            h(
              "div",
              { class: "row" },
              check.useBpm ? this.tempoButton(check) : false,
              check.useSig ? h(
                "button",
                {
                  type: "button",
                  class: "btn grow",
                  onclick: () => {
                    s.setFixes(setBpb(s.song.fixes, check.useSig, mainMeter(s.song.analysis)));
                    this.render();
                  }
                },
                t("useSig", check.sig)
              ) : false
            )
          )
        );
      }
      if (st.phase === "loading") out.push(this.busy("cardLoading"));
      if (st.error) out.push(h("p", { class: "note warn" }, t(st.error)));
      if ((st.error || !card.detailed) && st.phase === "idle" && this.sample)
        out.push(h("button", { type: "button", class: "btn", onclick: () => void this.details() }, t("tryAgain")));
      if (card.drummer.name) out.push(h("h3", {}, t("drummer")), h("p", {}, h("b", {}, card.drummer.name), ` · ${card.drummer.about}`));
      if (card.groove.summary) {
        out.push(h("h3", {}, t("groove")), h("p", {}, card.groove.summary));
        if (card.groove.techniques.length) out.push(h("p", { class: "chips" }, ...card.groove.techniques.map((x) => h("span", { class: "tag" }, x))));
        const d = card.groove.difficulty;
        if (d)
          out.push(
            h(
              "p",
              { class: "difficulty" },
              h("span", { class: "dots", "aria-hidden": "true" }, ...[1, 2, 3, 4, 5].map((i) => h("i", { class: i <= d ? "on" : void 0 }))),
              h("span", {}, `${t("difficulty", d)}. ${card.groove.difficultyNote}`)
            )
          );
      }
      if (card.plan.length)
        out.push(
          h("h3", {}, t("plan")),
          h(
            "ol",
            { class: "steps" },
            ...card.plan.map(
              (p) => h(
                "li",
                {},
                h("span", {}, h("b", {}, p.title), h("small", {}, `${sectionName(p.section, false)} · ${p.speed}% · ${p.tip}`)),
                h("button", { type: "button", class: "btn", "aria-label": `${t("startStep")}: ${p.title}`, onclick: () => this.practise(p) }, t("startStep"))
              )
            )
          )
        );
      if (card.funFacts.length) out.push(h("h3", {}, t("facts")), h("ul", { class: "facts" }, ...card.funFacts.map((f) => h("li", {}, f))));
      if (card.learnNext.length) {
        out.push(
          h("h3", {}, t("learnNext")),
          h(
            "ul",
            { class: "nextlist" },
            ...card.learnNext.map(
              (n) => h("li", {}, h("span", {}, h("b", {}, n.title), ` · ${n.artist}`, h("small", {}, n.why)), n.url ? link(n.url, t("openSpotify")) : false)
            )
          )
        );
        const pl = st.playlist;
        if (this.mcp && (pl === null || pl === "busy"))
          out.push(h("button", { type: "button", class: "btn", disabled: pl === "busy", onclick: () => void this.makePlaylist() }, t(pl ? "makingPlaylist" : "makePlaylist")));
        else if (pl && pl !== "busy") out.push(pl.url ? h("p", {}, link(pl.url, t("openPlaylist"))) : h("p", { class: "note" }, t(pl.premium ? "needsPremium" : "playlistFail")));
      }
      if (card.detailed) out.push(h("p", { class: "note" }, `${t("source")}${card.confidence === "low" ? ` ${t("confidenceLow")}` : ""}`));
      out.push(
        h(
          "div",
          { class: "row two" },
          card.detailed && this.sample ? h("button", { type: "button", class: "btn", onclick: () => void this.details() }, t("refresh")) : false,
          h(
            "button",
            {
              type: "button",
              class: "btn",
              onclick: () => {
                st.card = null;
                st.matches = null;
                st.playlist = null;
                void this.sync.saveCard(st.id, null);
                this.render();
                void this.find("");
              }
            },
            t("notThis")
          )
        )
      );
      return out;
    }
    async makePlaylist() {
      const st = this.state;
      if (!this.mcp || !st.card) return;
      st.playlist = "busy";
      this.render();
      try {
        st.playlist = await playlist(this.mcp, st.card);
      } catch (e) {
        console.warn(e);
        st.playlist = null;
        toast(t("playlistFail"));
      }
      this.render();
    }
    drumless() {
      const s = this.session;
      const alt = s.song.record.alt;
      const out = [h("h3", {}, t("drumsOffTitle"))];
      if (this.adding) return [...out, this.busy("altAdding")];
      if (alt) {
        const diff = Math.abs(alt.duration - s.song.record.duration);
        out.push(
          h("p", {}, alt.name),
          h("p", { class: diff > 1.5 || !alt.sure ? "note warn" : "note" }, diff > 1.5 ? t("altLonger", diff.toFixed(1)) : t(alt.sure ? "altAligned" : "altUnsure")),
          h(
            "div",
            { class: "row two" },
            h(
              "button",
              { type: "button", class: "btn", "aria-pressed": String(!s.drums), onclick: () => void s.setDrums(!s.drums).then(() => this.render()) },
              t(s.drums ? "drumsOn" : "drumsOff")
            ),
            h("button", { type: "button", class: "btn", onclick: () => void s.removeAlt().then(() => this.render()) }, t("removeAltB"))
          )
        );
      } else
        out.push(
          h("p", { class: "note" }, t("drumsOffHint")),
          h("div", { class: "row two" }, link("https://moises.ai", "Moises"), link("https://www.lalal.ai", "LALAL.AI")),
          h("button", { type: "button", class: "btn", onclick: () => $("altFile").click() }, t("addAlt"))
        );
      return out;
    }
    sheetsLinks() {
      const rec = this.session.song.record;
      const out = [h("h3", {}, t("sheetsTitle"))];
      if (!this.state.card && !rec.artist) return [...out, h("p", { class: "note" }, t("sheetsNeed"))];
      out.push(h("div", { class: "links" }, ...sheetLinks(rec.title, rec.artist).map((l) => link(l.url, t(l.key)))));
      return out;
    }
  };

  // src/climb/climb.ts
  var STEP2 = 5;
  var MIN = 50;
  function startClimb(start2, target, passes) {
    const pct = Math.max(MIN, Math.min(start2, target));
    return { pct, start: pct, target, passes, done: 0, clean: 0, finished: false };
  }
  var nextSpeed = (c) => Math.min(c.target, c.pct + STEP2);
  var lastPassNow = (c) => !c.finished && c.done === c.passes - 1 && c.pct < c.target;
  function passDone(c) {
    if (c.finished) return c;
    const done = c.done + 1;
    if (done < c.passes) return { ...c, done };
    const clean = Math.max(c.clean, c.pct);
    if (c.pct >= c.target) return { ...c, done, clean, finished: true };
    return { ...c, pct: nextSpeed(c), done: 0, clean };
  }
  function tooFast(c) {
    const pct = Math.max(MIN, c.pct - STEP2);
    return { ...c, pct, done: 0, clean: c.clean >= c.pct ? pct : c.clean, finished: false };
  }
  function confirmed(c, rating) {
    if (!c.clean || rating === "no") return 0;
    if (rating === "clean") return c.clean;
    const lower = c.clean - STEP2;
    return lower >= c.start ? lower : 0;
  }

  // src/climb/controller.ts
  var ClimbRun = class {
    constructor(session, changed, over) {
      this.session = session;
      this.changed = changed;
      this.over = over;
      session.on((change) => {
        if (!this.state || this.quiet) return;
        if (change === "pass") this.pass();
        else if (change === "song") this.end(false, true);
        else if (change === "loop" || change === "state" || change === "map") this.check();
      });
    }
    state = null;
    plan = null;
    songId = "";
    expected = 0;
    skip = false;
    /** The speed heard during each pass, by pass number. */
    heard = /* @__PURE__ */ new Map();
    timer = 0;
    /** While setting up, the player's own changes are not the drummer's. */
    quiet = false;
    get active() {
      return !!this.state;
    }
    get name() {
      return this.plan?.name ?? "";
    }
    start(plan) {
      const s = this.session;
      if (!s.song?.map.found || !s.player) return;
      if (this.state) this.end(false, false);
      s.player.pause();
      this.plan = plan;
      this.songId = s.song.record.id;
      this.state = startClimb(plan.start, plan.target, plan.passes);
      this.skip = false;
      this.heard.clear();
      this.quiet = true;
      s.setOverride({ repeat: true, countIn: 1, countEvery: false });
      s.setLoop(plan.loop);
      this.speed(this.state.pct);
      s.seek(timeOfBeat(s.song.map, plan.loop.from));
      void s.togglePlay();
      this.quiet = false;
      clearInterval(this.timer);
      this.timer = window.setInterval(() => this.sample(), 150);
      this.changed();
    }
    speed(pct, atWrap = false) {
      this.expected = pct;
      this.session.setSpeed(pct, atWrap);
    }
    sample() {
      const p = this.session.player;
      if (!p?.playing) return;
      const st = p.state();
      if (st.count === void 0 && st.heard !== void 0) this.heard.set(st.pass, st.heard);
    }
    check() {
      const s = this.session;
      const plan = this.plan;
      if (!plan || !this.state) return;
      const loop = s.loop;
      if (!loop || s.fixing || s.speed !== this.expected) this.end(true, false);
      else if (loop.from !== plan.loop.from || loop.to !== plan.loop.to) {
        if (s.status.kind === "analysing") this.plan = { ...plan, loop };
        else this.end(true, false);
      }
    }
    pass() {
      let c = this.state;
      const st = this.session.player.state();
      const was = this.heard.get(st.pass - 1);
      this.heard.delete(st.pass - 1);
      if (this.skip) this.skip = false;
      else if (was === void 0 || Math.abs(was - c.pct / 100) < 1e-3) c = passDone(c);
      this.state = c;
      if (c.finished) {
        this.session.player.pause();
        this.end(true, false);
        return;
      }
      const want = lastPassNow(c) ? nextSpeed(c) : c.pct;
      if (want !== this.expected) this.speed(want, lastPassNow(c));
      this.changed();
    }
    tooFast() {
      if (!this.state || this.state.pct <= MIN) return;
      this.state = tooFast(this.state);
      this.skip = !!this.session.player?.playing;
      this.speed(this.state.pct);
      this.changed();
    }
    stop() {
      this.session.player?.pause();
      this.end(true, false);
    }
    end(rate, songGone) {
      const c = this.state;
      const plan = this.plan;
      if (!c || !plan) return;
      this.state = null;
      clearInterval(this.timer);
      this.session.setOverride(null);
      const s = this.session;
      const map = !songGone && s.song?.record.id === this.songId ? s.song.map : null;
      if (map && s.speed === this.expected && s.speed !== c.pct) s.setSpeed(c.pct);
      this.changed();
      if (rate && map) {
        this.over(
          { songId: this.songId, name: plan.name, a: timeOfBeat(map, plan.loop.from), b: timeOfBeat(map, plan.loop.to), climb: c },
          true
        );
      }
    }
    static best(r, rating) {
      const p = confirmed(r.climb, rating);
      return p ? { a: r.a, b: r.b, p, at: Date.now() } : null;
    }
  };

  // src/ui/climbui.ts
  var ClimbUi = class {
    constructor(session, profiles, changed) {
      this.session = session;
      this.profiles = profiles;
      this.changed = changed;
      this.run = new ClimbRun(
        session,
        () => this.paint(),
        (r) => this.rate(r)
      );
      $("bClimbStop").onclick = () => this.run.stop();
      $("bTooFast").onclick = () => {
        this.run.tooFast();
        if (this.run.state) announce(`${this.run.state.pct}%`);
      };
      $("bClimbGo").onclick = () => this.go();
      const slider2 = $("climbStart");
      slider2.oninput = () => {
        this.start = +slider2.value;
        this.paintStart();
      };
      for (const id of ["dClimb", "dRate"]) {
        const d = $(id);
        d.addEventListener("click", (e) => {
          if (e.target === d || e.target.closest("[data-close]")) d.close();
        });
      }
      for (const [id, rating] of [["bRateClean", "clean"], ["bRateNearly", "nearly"], ["bRateNo", "no"]])
        $(id).onclick = () => this.rated(rating);
    }
    run;
    choices = [];
    pick = 0;
    start = 70;
    result = null;
    /** The speed to show on the map for a part: the best the player has confirmed. */
    bestFor(from, to) {
      const s = this.session.song;
      if (!s?.map.found) return 0;
      const a = timeOfBeat(s.map, from);
      const b = timeOfBeat(s.map, to);
      return Math.max(0, ...this.profiles.bests(s.record.id).filter((x) => Math.abs(x.a - a) < 2 && Math.abs(x.b - b) < 2).map((x) => x.p));
    }
    open() {
      const s = this.session;
      const map = s.song?.map;
      if (!map?.found) return;
      this.choices = map.sections.map((x) => ({ from: x.startBeat, to: x.endBeat, name: shownName(x) }));
      let pick = -1;
      if (s.loop) {
        const parts = s.loopParts();
        pick = this.choices.findIndex((c) => c.from === s.loop.from && c.to === s.loop.to);
        if (pick < 0) {
          const name = parts ? [.../* @__PURE__ */ new Set([this.choices[parts[0]].name, this.choices[parts[1]].name])].join(" → ") : t("climbLoop");
          this.choices.unshift({ from: s.loop.from, to: s.loop.to, name });
          pick = 0;
        }
      }
      if (pick < 0) {
        const time = s.player?.state().t ?? 0;
        pick = Math.max(0, map.sections.findIndex((x) => timeOfBeat(map, x.endBeat) > time + 0.1));
      }
      this.select(pick);
      $("dClimb").showModal();
      this.render();
      $("climbParts").querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest", inline: "center" });
    }
    select(i) {
      this.pick = i;
      const c = this.choices[i];
      const best = this.bestFor(c.from, c.to);
      this.start = best ? Math.max(MIN, Math.min(best - 5, this.profiles.progress.set.target - 5)) : 70;
    }
    paintStart() {
      const slider2 = $("climbStart");
      slider2.value = String(this.start);
      slider2.style.setProperty("--fill", `${(this.start - MIN) / (100 - MIN) * 100}%`);
      setText($("climbStartOut"), `${this.start}%`);
    }
    render() {
      const set = this.profiles.progress.set;
      $("climbParts").replaceChildren(
        ...this.choices.map((c, i) => {
          const best = this.bestFor(c.from, c.to);
          return h(
            "button",
            { type: "button", "aria-pressed": String(i === this.pick), onclick: () => (this.select(i), this.render()) },
            c.name,
            best ? h("small", {}, `${best}%`) : false
          );
        })
      );
      this.paintStart();
      const seg2 = (id, values, current, label, pick) => $(id).replaceChildren(
        ...values.map((v) => h("button", { type: "button", "aria-pressed": String(v === current), onclick: () => (pick(v), this.render()) }, label(v)))
      );
      seg2("climbTarget", TARGETS, set.target, (v) => `${v}%`, (target) => this.profiles.setSettings({ target }));
      seg2("climbPasses", [2, 3, 4], set.passes, String, (passes) => this.profiles.setSettings({ passes }));
    }
    go() {
      const c = this.choices[this.pick];
      if (!c) return;
      const set = this.profiles.progress.set;
      const plan = { loop: { from: c.from, to: c.to }, name: c.name, start: this.start, target: Math.max(set.target, this.start), passes: set.passes };
      $("dClimb").close();
      for (const id of ["dSections", "dSpeed"]) $(id).close();
      this.run.start(plan);
    }
    /** The bar over the tempo row. */
    paint() {
      const c = this.run.state;
      $("app").classList.toggle("climbing", !!c);
      $("climbBar").hidden = !c;
      if (c) {
        setText($("climbPct"), `${c.pct}%`);
        const next = c.pct >= c.target ? t("climbTop") : t("climbNext", nextSpeed(c));
        setText($("climbInfo"), next);
        $("climbDots").setAttribute("aria-label", t("climbPass", Math.min(c.passes, c.done + 1), c.passes));
        $("bTooFast").disabled = c.pct <= MIN;
        $("climbBar").classList.toggle("last", lastPassNow(c));
        const dots = Array.from({ length: c.passes }, (_, i) => h("i", { class: i < c.done ? "on" : i === c.done ? "cur" : void 0 }));
        $("climbDots").replaceChildren(...dots);
      }
      this.changed();
    }
    rate(r) {
      if (!r.climb.clean) {
        toast(t("climbEnded"), void 0, 3e3);
        return;
      }
      this.result = r;
      setText($("rateQ"), t("climbRate", r.climb.clean));
      setText($("rateName"), r.name);
      const d = $("dRate");
      if (!d.open && !document.querySelector("dialog[open]")) d.showModal();
    }
    rated(rating) {
      const r = this.result;
      $("dRate").close();
      this.result = null;
      if (!r) return;
      const best = ClimbRun.best(r, rating);
      if (!best) return;
      this.profiles.addBest(r.songId, best);
      toast(t("climbSaved", r.name, best.p), void 0, 4e3);
    }
  };

  // src/profiles/code.ts
  var MAXCODE = 2e5;
  var MAXRAW = 1e6;
  var MAXLEN = 6e4;
  var b64e = (u8) => {
    let s = "";
    for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode(...u8.subarray(i, i + 8192));
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  var b64d = (t2) => {
    let s = t2.replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    const bin = atob(s);
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  };
  var fnv = (s) => {
    let x = 2166136261;
    for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619) >>> 0;
    return x.toString(36);
  };
  async function pipe(data, stream, max = Infinity) {
    const reader = new Blob([data]).stream().pipeThrough(stream).getReader();
    const parts = [];
    let size2 = 0;
    for (; ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      size2 += value.length;
      if (size2 > max) {
        void reader.cancel().catch(() => {
        });
        throw new Error("big");
      }
      parts.push(value);
    }
    return new Uint8Array(await new Blob(parts).arrayBuffer());
  }
  async function encodeCode(name, p) {
    const payload = {
      n: name,
      v: { gl2_log: JSON.stringify(p.log), gl2_set: JSON.stringify(p.set), gl2_climb: JSON.stringify(p.climb) },
      t: { gl2_set: p.set.upd }
    };
    const raw = new TextEncoder().encode(JSON.stringify(payload));
    let mode = "p";
    let body = raw;
    if (typeof CompressionStream === "function") {
      try {
        body = await pipe(raw, new CompressionStream("deflate-raw"));
        mode = "z";
      } catch {
      }
    }
    const pl = mode + b64e(body);
    return `GLAB1-${pl}.${fnv(pl)}`;
  }
  async function decodeCode(text3) {
    let t2 = String(text3 ?? "").replace(/\s+/g, "");
    const found = /[A-Z]{2,8}\d{1,2}-[zp][A-Za-z0-9_-]*\.[a-z0-9]{1,8}/.exec(t2);
    if (found) t2 = found[0];
    if (!t2) return { error: "e_empty" };
    if (t2.length > MAXCODE) return { error: "e_big" };
    const m = /^([A-Z]{2,8})(\d{1,2})-([zp][A-Za-z0-9_-]*)\.([a-z0-9]{1,8})$/.exec(t2);
    const prefix = /^([A-Z]{2,8})\d{1,2}-/.exec(t2)?.[1];
    if (prefix && prefix !== "GLAB" && prefix !== "GL") return { error: "e_app" };
    if (!m) return { error: "e_bad" };
    if (m[2] !== "1") return { error: "e_ver" };
    if (fnv(m[3]) !== m[4]) return { error: "e_bad" };
    try {
      let bytes = b64d(m[3].slice(1));
      if (m[3][0] === "z") bytes = await pipe(bytes, new DecompressionStream("deflate-raw"), MAXRAW);
      if (bytes.length > MAXRAW) return { error: "e_big" };
      const o = JSON.parse(new TextDecoder().decode(bytes));
      const v = o?.v;
      if (!v || typeof v !== "object") return { error: "e_bad" };
      const read2 = (key) => {
        const s = v[key];
        if (typeof s !== "string" || s.length > MAXLEN) return null;
        try {
          return JSON.parse(s);
        } catch {
          return null;
        }
      };
      const progress = emptyProgress();
      if (prefix === "GLAB") {
        progress.log = cleanLog(read2("gl2_log"));
        progress.set = cleanSettings(read2("gl2_set"));
        progress.climb = cleanBests(read2("gl2_climb"));
      } else {
        progress.log = cleanLog(read2("gl_log"));
        const old = read2("gl_prefs");
        if (old) {
          const upd = Number(o.t?.gl_prefs) || 1;
          progress.set = cleanSettings({ goal: old.goal, passes: old.n, target: old.target === 125 ? 110 : old.target, upd: Math.min(upd, Date.now()) });
        }
      }
      progress.set.upd = Math.min(progress.set.upd, Date.now());
      if (!Object.keys(progress.log).length && !progress.set.upd && !Object.keys(progress.climb).length) return { error: "e_empty" };
      return { name: typeof o.n === "string" ? o.n : "", progress };
    } catch (e) {
      return { error: e instanceof Error && e.message === "big" ? "e_big" : "e_bad" };
    }
  }

  // src/ui/progress.ts
  var initial = (name) => [...name][0]?.toUpperCase() ?? "";
  var locale = () => currentLang() === "hu" ? "hu-HU" : "en-GB";
  var dayName = (key) => {
    const [y, m, d] = key.split("-").map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(locale(), { month: "short", day: "numeric", weekday: "short" });
  };
  var minutes = (d) => Math.floor((d?.s ?? 0) / 60);
  var ProgressSheet = class {
    /** `untold`: the line about sharing has not been read yet. */
    constructor(profiles, untold = () => false, read2 = () => {
    }) {
      this.profiles = profiles;
      this.untold = untold;
      this.read = read2;
      const d = this.dialog;
      d.addEventListener("close", () => {
        this.form = null;
        this.error = "";
        this.code = "";
        this.moveNote = "";
      });
      profiles.on((e) => {
        this.ring();
        if (e.type === "goal") toast(t("goalToast", e.goal), void 0, 6e3);
        if (d.open && !d.contains(document.activeElement?.closest("input, textarea") ?? null)) this.render();
      });
    }
    form = null;
    error = "";
    code = "";
    moveNote = "";
    movingOpen = false;
    picked = 29;
    ringKey = "";
    get dialog() {
      return $("dMe");
    }
    open() {
      this.picked = 29;
      this.render();
      this.dialog.showModal();
      this.dialog.querySelector(".sheetbody").scrollTop = 0;
    }
    /** The ring in the header: how far today's goal is. */
    ring() {
      const p = this.profiles;
      const day = p.progress.log[dayKey()];
      const goal = p.progress.set.goal;
      const part = Math.min(1, (day?.s ?? 0) / (goal * 60));
      const name = p.current?.name ?? "";
      const key = `${Math.round(part * 100)}|${name}|${!!day?.m}|${currentLang()}|${minutes(day)}|${goal}`;
      if (key === this.ringKey) return;
      this.ringKey = key;
      const b = $("bMe");
      b.style.setProperty("--p", `${part * 100}%`);
      b.classList.toggle("met", !!day?.m);
      b.setAttribute("aria-label", `${t("me")}: ${t("ofGoal", minutes(day), goal)}${name ? `, ${name}` : ""}`);
      b.firstElementChild.replaceChildren(name ? document.createTextNode(initial(name)) : icon("person"));
    }
    render() {
      const body = $("meBody");
      const scroll = body.scrollTop;
      const focus = document.activeElement instanceof HTMLElement && body.contains(document.activeElement) ? document.activeElement.dataset.k : "";
      body.replaceChildren(...this.who(), this.today(), ...this.goal(), ...this.chart(), ...this.recent(), this.status(), ...this.move());
      body.scrollTop = scroll;
      if (focus) body.querySelector(`[data-k="${focus}"]`)?.focus();
    }
    who() {
      const p = this.profiles;
      const list2 = p.list;
      const chip = (id, name, pic) => h(
        "button",
        { type: "button", class: "who", "data-k": `who-${id}`, "aria-pressed": String(p.id === id), onclick: () => (this.form = null, p.select(id), this.render()) },
        h("i", { "aria-hidden": "true" }, pic),
        h("span", {}, name)
      );
      const chips = h(
        "div",
        { class: "whos", role: "group", "aria-label": t("who") },
        ...p.id === ME || !list2.length ? [chip(ME, t("meName"), icon("person"))] : [],
        ...list2.map((x) => chip(x.id, x.name, document.createTextNode(initial(x.name)))),
        h(
          "button",
          { type: "button", class: "who add", "data-k": "add", onclick: () => this.openForm(null) },
          h("i", { "aria-hidden": "true" }, icon("plus")),
          h("span", {}, t("addName"))
        )
      );
      const out = [h("h3", { class: "first" }, t("who")), chips];
      if (this.untold())
        out.unshift(
          h("div", { class: "sharenote inline" }, h("span", {}, t("shareNote")), h("button", { type: "button", class: "btn primary", "data-k": "told", onclick: () => (this.read(), this.render()) }, t("shareOk")))
        );
      const current = p.current;
      if (this.form) out.push(this.nameForm());
      else if (current) {
        out.push(
          h(
            "div",
            { class: "row two" },
            h("button", { type: "button", class: "btn", "data-k": "rename", onclick: () => this.openForm(current) }, t("renameName")),
            h("button", { type: "button", class: "btn danger", "data-k": "delete", onclick: () => void this.remove(current) }, t("removeName"))
          )
        );
        if (p.unnamedPractice)
          out.push(h("button", { type: "button", class: "btn", onclick: () => (p.takeUnnamed(), this.render()) }, t("takeUnnamed")));
      }
      if (this.error) out.push(h("p", { class: "note warn", role: "alert" }, t(this.error)));
      return out;
    }
    openForm(profile) {
      this.form = { rename: profile?.id ?? null };
      this.error = "";
      this.render();
      const input = $("nameInput");
      input.value = profile?.name ?? "";
      input.focus();
    }
    nameForm() {
      const input = h("input", { id: "nameInput", class: "text", type: "text", maxlength: 20, autocomplete: "off", "aria-label": t("nameLabel"), placeholder: t("nameLabel") });
      const submit = async (e) => {
        e.preventDefault();
        const rename = this.form?.rename ?? null;
        input.blur();
        if (!rename && this.untold()) this.read();
        const error = rename ? await this.profiles.rename(rename, input.value) : await this.profiles.add(input.value);
        this.error = error;
        if (!error) this.form = null;
        this.render();
      };
      return h(
        "form",
        { class: "row", onsubmit: submit },
        input,
        h("button", { type: "submit", class: "btn primary" }, t("save")),
        h("button", { type: "button", class: "btn icon", "aria-label": t("cancel"), onclick: () => (this.form = null, this.error = "", this.render()) }, icon("close"))
      );
    }
    async remove(profile) {
      const local = profile.local || this.profiles.world === "l";
      if (!await ask(t(local ? "deleteLocalAsk" : "deleteProfileAsk", profile.name), "removeName", true)) return;
      this.error = await this.profiles.remove(profile.id);
      this.render();
    }
    today() {
      const p = this.profiles;
      const day = p.progress.log[dayKey()];
      const goal = p.progress.set.goal;
      const n = streak(p.progress.log);
      const part = Math.min(1, (day?.s ?? 0) / (goal * 60));
      return h(
        "section",
        { class: day?.m ? "today met" : "today" },
        h(
          "div",
          { class: "bigring", style: `--p: ${part * 100}%`, "aria-hidden": "true" },
          h("b", {}, String(minutes(day))),
          h("span", {}, t("minutes", "").trim())
        ),
        h(
          "div",
          {},
          h("h3", { class: "first" }, day?.m ? t("goalDone") : t("today")),
          h("p", {}, t("ofGoal", minutes(day), goal)),
          h("p", { class: "streak" }, n === 0 ? t("streakNone") : n === 1 ? t("streakOne") : t("streakDays", n))
        )
      );
    }
    goal() {
      const p = this.profiles;
      return [
        h(
          "div",
          { class: "field", role: "group", "aria-label": t("dailyGoal") },
          h("span", {}, t("dailyGoal")),
          h(
            "div",
            { class: "seg five" },
            ...GOALS.map(
              (g) => h(
                "button",
                { type: "button", "data-k": `goal-${g}`, "aria-pressed": String(p.progress.set.goal === g), onclick: () => (p.setSettings({ goal: g }), this.render()) },
                t("minutes", g)
              )
            )
          )
        )
      ];
    }
    chart() {
      const log = this.profiles.progress.log;
      const goal = this.profiles.progress.set.goal;
      const keys = Array.from({ length: 30 }, (_, i) => dayAgo(29 - i));
      if (!keys.some((k) => log[k]?.s)) return [];
      const values = keys.map((k) => (log[k]?.s ?? 0) / 60);
      const top = Math.max(goal * 1.3, ...values);
      const caption = h("p", { class: "note chartnote", "aria-live": "polite" });
      const bars = keys.map(
        (k, i) => h("i", { class: log[k]?.m ? "met" : void 0, style: `height:${values[i] ? Math.max(3, 100 * values[i] / top) : 0}%` })
      );
      const show = (i) => {
        this.picked = i;
        bars.forEach((b, j) => b.classList.toggle("sel", j === i));
        const d = log[keys[i]];
        setText(caption, `${dayName(keys[i])} · ${t("dayLine", minutes(d), d?.l ?? 0, d?.r ?? 0)}`);
      };
      const plot = h(
        "div",
        { class: "chart", role: "img", tabindex: 0, "data-k": "chart", "aria-label": t("chartLabel", goal) },
        h("span", { class: "goalline", style: `bottom:${100 * goal / top}%` }, h("small", {}, t("goalLine", goal))),
        h("div", { class: "chartbars" }, ...bars)
      );
      const at = (e) => {
        const r = plot.getBoundingClientRect();
        show(Math.max(0, Math.min(29, Math.floor((e.clientX - r.left) / r.width * 30))));
      };
      plot.addEventListener("pointerdown", at);
      plot.addEventListener("pointermove", (e) => (e.pointerType === "mouse" || e.buttons) && at(e));
      plot.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        show(Math.max(0, Math.min(29, this.picked + (e.key === "ArrowLeft" ? -1 : 1))));
      });
      show(this.picked);
      return [h("h3", {}, t("last30")), plot, caption];
    }
    recent() {
      const log = this.profiles.progress.log;
      const days = Array.from({ length: 30 }, (_, i) => dayAgo(i)).filter((k) => (log[k]?.s ?? 0) >= 30).slice(0, 7);
      if (!days.length) return [h("p", { class: "note" }, t("noPractice"))];
      return [
        h(
          "ul",
          { class: "days", "aria-label": t("recent") },
          ...days.map(
            (k) => h(
              "li",
              {},
              h("b", {}, dayName(k)),
              h("span", {}, t("dayLine", minutes(log[k]), log[k].l, log[k].r)),
              log[k].m ? h("i", { title: t("goalDone") }, icon("check")) : h("i")
            )
          )
        )
      ];
    }
    status() {
      const state = this.profiles.state;
      const key = state === "local" ? "stLocal" : state === "loading" ? "stLoading" : state === "synced" ? "stSynced" : state === "offline" ? "stOffline" : "stReadonly";
      return h("p", { class: `note sync ${state}`, id: "syncState" }, icon(state === "synced" ? "cloud" : "device"), h("span", {}, t(key)));
    }
    move() {
      const out = [
        h(
          "button",
          {
            type: "button",
            class: "btn wide",
            "data-k": "move",
            "aria-expanded": String(this.movingOpen),
            onclick: () => {
              this.movingOpen = !this.movingOpen;
              this.render();
            }
          },
          t("move"),
          icon("down")
        )
      ];
      if (!this.movingOpen) return out;
      const field = h("textarea", { class: "text code", rows: 3, "aria-label": t("pasteHere"), placeholder: t("pasteHere"), spellcheck: "false" });
      out.push(
        h("p", { class: "note" }, t("moveHint")),
        h("button", { type: "button", class: "btn", "data-k": "make", onclick: () => void this.make() }, t("makeCode"))
      );
      if (this.code) {
        const box = h("textarea", { class: "text code", id: "codeOut", rows: 3, readonly: "readonly", "aria-label": t("codeLabel") });
        box.value = this.code;
        out.push(box, h("button", { type: "button", class: "btn", "data-k": "copy", onclick: () => void this.copy(box) }, t("copyCode")));
      }
      out.push(field, h("button", { type: "button", class: "btn", "data-k": "load", onclick: () => void this.load(field.value) }, t("loadCode")));
      out.push(h("p", { class: "note warn", role: "status" }, this.moveNote));
      return out;
    }
    async make() {
      this.code = await encodeCode(this.profiles.current?.name ?? "", this.profiles.progress ?? emptyProgress());
      this.moveNote = "";
      this.render();
      $("codeOut").scrollIntoView({ block: "nearest" });
    }
    async copy(box) {
      box.select();
      try {
        await navigator.clipboard.writeText(this.code);
        this.moveNote = t("copied");
      } catch {
      }
      this.render();
    }
    async load(text3) {
      const got = await decodeCode(text3);
      if ("error" in got) this.moveNote = t(got.error);
      else {
        const name = await this.profiles.importProgress(got.name, got.progress);
        this.moveNote = name === null ? t("saveFailed") : name ? t("imported", name) : t("importedMe");
        this.code = "";
      }
      this.render();
    }
  };

  // src/cloud/voice.ts
  var recognition = () => {
    const w = window;
    return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
  };
  var dictation = null;
  var declined = false;
  var REFUSED = /not[_-]?(granted|allowed)|denied|permission|blocked/;
  async function prepareVoice() {
    dictation = await capability("dictation");
    return canListen();
  }
  var canListen = () => !declined && (!!dictation || !!recognition());
  function listen(lang2, hooks) {
    let over = false;
    const end = (failed) => {
      if (over) return;
      over = true;
      hooks.end(failed);
    };
    const d = dictation;
    if (d) {
      let settled = "";
      const offs = [
        d.onPartial((e) => !over && e.text && hooks.text(`${settled}${e.text}`.trim(), false)),
        d.onFinal((e) => {
          if (over) return;
          settled += e.text;
          hooks.text(settled.trim(), true);
        }),
        d.onState((e) => {
          if (e.state !== "idle") return;
          if (REFUSED.test(e.reason ?? "")) declined = true;
          finish(!!e.reason && !["stopped", "viewer_stopped", "hidden", "time_limit", "dismissed"].includes(e.reason));
        })
      ];
      const finish = (failed) => {
        for (const off of offs) off?.();
        end(failed);
      };
      d.start({ language: lang2 }).catch((e) => {
        const code = errorCode(e);
        if (REFUSED.test(code)) declined = true;
        finish(code !== "stopped" && code !== "dismissed");
      });
      return {
        stop: () => {
          void d.stop().catch(() => {
          });
        }
      };
    }
    const Ctor = recognition();
    if (!Ctor) {
      queueMicrotask(() => end(true));
      return { stop: () => {
      } };
    }
    const r = new Ctor();
    r.lang = lang2 === "hu" ? "hu-HU" : "en-US";
    r.interimResults = false;
    r.maxAlternatives = 1;
    r.onresult = (e) => {
      const last = e.results[e.results.length - 1];
      if (last?.[0]) hooks.text(last[0].transcript, true);
    };
    r.onerror = (e) => {
      if (REFUSED.test(e?.error ?? "")) declined = true;
      end(true);
    };
    r.onend = () => end(false);
    try {
      r.start();
    } catch {
      queueMicrotask(() => end(true));
    }
    return { stop: () => r.stop() };
  }

  // src/commands/parse.ts
  var fold = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  var NUMBERS = {
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    ten: 10,
    twenty: 20,
    "a couple of": 2,
    "a couple": 2,
    couple: 2,
    "a few": 3,
    few: 3,
    "a bit": 2,
    egy: 1,
    "ketto": 2,
    "ket": 2,
    "harom": 3,
    "negy": 4,
    "ot": 5,
    "tiz": 10,
    "par": 2,
    "nehany": 3
  };
  var PART_WORDS = [
    ["Pre-chorus", /pre.?chorus|elo.?refr|felvezetes/],
    ["Chorus", /chorus|cjorus|corus|refr[ee]n|hook/],
    ["Verse", /verse|verz|versszak/],
    ["Intro", /intro|bevezet/],
    ["Bridge", /bridge|hid|hid\b|atvezet/],
    ["Outro", /outro|befejez|lezaras/],
    ["Solo", /solo|szolo/],
    ["Break", /\bbreak\b|leallas/]
  ];
  var ORDINAL = {
    first: 1,
    "1st": 1,
    "elso": 1,
    second: 2,
    "2nd": 2,
    "masodik": 2,
    third: 3,
    "3rd": 3,
    "harmadik": 3,
    fourth: 4,
    "4th": 4,
    "negyedik": 4,
    last: -1,
    final: -1,
    "utolso": -1,
    next: "next",
    "kovetkezo": "next"
  };
  var MENTION = /(?:(?<![\p{L}])(first|1st|second|2nd|third|3rd|fourth|4th|last|final|next|elso|masodik|harmadik|negyedik|utolso|kovetkezo)\s+)?(pre.?chorus|chorus|cjorus|corus|refr[ee]n[\p{L}]*|hook|verse[\p{L}]*|verz[\p{L}]*|versszak[\p{L}]*|intro|intro[\p{L}]*|bevezet[\p{L}]*|bridge|hid[\p{L}]*|hid(?![\p{L}])|atvezet[\p{L}]*|outro|outro[\p{L}]*|befejez[\p{L}]*|solo|szolo[\p{L}]*|\bbreak\b|felvezetes(?![\p{L}]*(?:\s+(?:be|ki)(?![\p{L}])))|lezaras[\p{L}]*|leallas[\p{L}]*)(?:\s*(\d)\b)?/gu;
  var SIMPLE = /^\s*(play|pause|stop|start|go|resume|continue|reset|back to normal|normal( mode)?|slower|faster|drums? (on|off)|no drums|(click|count.?in|lead.?in) (on|off)|stop the loop|loop off|ismetles ki|inditas|indit(sd)?|allj|megall|szunet|mehet|lassabban|gyorsabban|dobbal|dob (be|ki|nelkul)|(kattogas|metronom|beszamolas|rafutas) (be|ki))\s*[.!]?\s*$/;
  var isSimple = (text3) => SIMPLE.test(fold(text3));
  var BARE = /^\s*(?:(?:a bit|a little|egy (?:kicsit|picit)|kicsit|picit)\s+)?(slower|slow down|lassabban|lassits|faster|speed up|gyorsabban|gyorsits)(?:\s+please)?\s*$/;
  function findPart(f, label, occ, after) {
    const list2 = f.parts.map((s, i) => ({ s, i })).filter((o) => o.s.label === label);
    if (!list2.length) return null;
    if (occ === -1) return list2[list2.length - 1].i;
    if (typeof occ === "number" && occ > 0) return list2[Math.min(occ, list2.length) - 1].i;
    if (after >= 0) return (list2.find((o) => o.i > after) ?? list2[list2.length - 1]).i;
    if (occ === "next") return (list2.find((o) => o.s.start > f.time) ?? list2[0]).i;
    if (f.parts[f.current]?.label === label) return f.current;
    return (list2.find((o) => o.s.start > f.time) ?? list2[0]).i;
  }
  function mentions(t2, f) {
    const out = [];
    let prev = -1;
    const atEnd = /at the end|a vegen/.test(t2);
    for (const m of t2.matchAll(MENTION)) {
      const label = PART_WORDS.find(([, re]) => re.test(m[2]))?.[0];
      if (!label) continue;
      let occ = m[1] ? ORDINAL[m[1]] : m[3] ? +m[3] : 0;
      if (!occ && atEnd && !out.length) occ = -1;
      const i = findPart(f, label, occ, occ ? -1 : prev);
      if (i === null) out.push({ missing: label });
      else {
        out.push({ i });
        prev = i;
      }
    }
    return out;
  }
  function parseCommand(raw, f) {
    const whole = raw.normalize("NFC").trim();
    let t2 = " " + fold(raw).replace(/[\u2019']/g, "'").replace(/[.,!?]/g, " ") + " ";
    const named = fold(whole).match(/^(?:this is|this song is|the song is|it'?s called|ez a dal|ez a szam)\s+["\u201c]?(.{3,}?)["\u201d]?\s*$/);
    if (named) {
      const at = fold(whole).lastIndexOf(named[1]);
      return [{ type: "identify", q: whole.slice(at, at + named[1].length) }];
    }
    const bare = t2.match(BARE)?.[1];
    if (bare) return [{ type: "tempo_delta_bpm", value: /slow|lass/.test(bare) ? -3 : 3 }];
    for (const [w, n] of Object.entries(NUMBERS)) t2 = t2.replace(new RegExp("(^|\\s)" + w + "(?=\\s)", "g"), " " + n);
    if (/reset|back to normal|normal mode|alaphelyzet|normal mod|vissza.{0,6}normal/.test(t2)) return [{ type: "reset" }];
    if (/drums?\s*(off|out)|no drums|without (the )?drums|drumless|dob nelkul|dobok nelkul|vedd ki a dob| dob ki /.test(t2))
      return [{ type: "drums", on: false }];
    if (/drums?\s*(on|back|in)\b|with (the )?drums|dobbal|dobokkal|vissza a dob| dob be /.test(t2)) return [{ type: "drums", on: true }];
    if (/(shift|move|nudge|eltol|told).{0,30}(beat|one|utes|egyes)|(one|1|beat 1).{0,12}(is|was).{0,12}(early|late|off)/.test(t2)) {
      const late = /(is|was|comes|sounds|feels).{0,14}\blate\b|too late|kesik/.test(t2);
      const early = /(is|was|comes|sounds|feels).{0,14}\bearly\b|too early|siet/.test(t2);
      const later = early || !late && /later|right|forward|ahead|kesobb|elore/.test(t2);
      return [{ type: "shift_beat", beats: later ? 1 : -1 }];
    }
    const mods = [];
    const LEAD = "lead.?in|run.?up|pre.?roll|count.?in|beszamol|rafutas|felvezetessel|felvezet[a-z]*(?=\\s+(?:be|ki)\\s)|elotte 2 utem";
    if (new RegExp(LEAD).test(t2))
      mods.push({
        type: "lead_in",
        on: !new RegExp(`(\\bno\\b|without|\\boff\\b|nelkul|(^|\\s)ne(\\s|$)|kikapcs).{0,14}(${LEAD}|felvezet)|(${LEAD})[a-z]*.{0,6}(^|\\s)(off|ki)\\b`).test(t2)
      });
    const once = /\bonce\b|one time|single|egyszer(?![\p{L}])/u.test(t2);
    if (once) mods.push({ type: "repeat", on: false });
    else if (/continuous|keep looping|over and over|forever|folyamatos|vegtelen/.test(t2)) mods.push({ type: "repeat", on: true });
    const core = parseCore(t2, once, f);
    if (!core) return mods.length ? mods : null;
    return [...mods, ...core];
  }
  function parseCore(t2, once, f) {
    const num4 = t2.match(/(\d+(?:\.\d+)?)/)?.[1];
    const N = num4 ? +num4 : null;
    const loopWord = /\bloop|repeat|over and over|again and again|practi[cs]e|gyakorol|ismetel|ismetl|vegtelen|ujra es ujra|hurok/.test(t2);
    const rep = once ? [] : [{ type: "repeat", on: true }];
    if (/(\bstop|\bend the|cancel|turn off|no more|kikapcs|\sne)\s.*(loop|ismetl|hurok)|unloop|loop off|(ismetl[\p{L}]*|hurok)\s+(ki(?![\p{L}])|kikapcs|le(?![\p{L}]))/u.test(t2)) return [{ type: "loop_off" }];
    if (/half speed|fel sebesseg/.test(t2)) return [{ type: "speed_percent", value: 50 }];
    if (/normal speed|full speed|original speed|real speed|eredeti|normal/.test(t2)) return [{ type: "speed_percent", value: 100 }];
    const slower = /slow|down|lower|lass|lejjebb|csokk/.test(t2);
    const faster = /fast|speed up|\bup\b|higher|quick|gyors|feljebb|novel/.test(t2);
    if (N !== null && /bpm|beats? per|tempo|utes/.test(t2) && (slower || faster)) return [{ type: "tempo_delta_bpm", value: slower ? -N : N }];
    if ((slower || faster) && /bpm|tempo|speed|sebess|tempo/.test(t2) && N === null) return [{ type: "tempo_delta_bpm", value: slower ? -3 : 3 }];
    if (N !== null && /percent|%|szazal|speed|sebess/.test(t2)) {
      if (slower || faster) return [{ type: "speed_delta_percent", value: slower ? -N : N }];
      return [{ type: "speed_percent", value: N }];
    }
    if (N !== null && /bpm/.test(t2) && /(to|at|on|play at)\s+\d/.test(t2)) return [{ type: "tempo_target_bpm", value: N }];
    const sub = [[4, /16th|tizenhatod/], [3, /triplet|triola/], [2, /8th|eighth|nyolcad/], [1, /quarter|negyed/]].find(([, re]) => re.test(t2));
    if (sub && /click|metronom|subdiv|count|kattog|in\s/.test(t2)) return [{ type: "subdivision", value: sub[0] }, { type: "click", on: true }];
    if (/click|metronom|kattog/.test(t2) && /off|mute|\bno\b|nelkul|kapcsold ki|\bki\b/.test(t2)) return [{ type: "click", on: false }];
    if (/click|metronom|kattog/.test(t2) && /\bon\b|back|\bbe\b/.test(t2)) return [{ type: "click", on: true }];
    const bm = t2.match(/(\d+)\s*(bars?|utem)/);
    const ms = mentions(t2, f);
    if (loopWord && bm && !ms.length) return [...rep, { type: "loop_bars", bars: +bm[1] }, { type: "play" }];
    if (ms.length) {
      const miss = ms.find((m) => "missing" in m);
      if (miss) return [{ type: "missing", label: miss.missing }];
      const idx = ms.map((m) => m.i);
      const lo = Math.min(...idx);
      const hi = Math.max(...idx);
      const toEnd = /till the end|until the end|to the end|vegeig/.test(t2);
      const to = toEnd ? f.parts.length - 1 : hi;
      if (loopWord || /\bjust\b|\bonly\b|csak/.test(t2) || ms.length > 1 || toEnd) {
        const playOnce = once || !loopWord && /\bplay\b|give me|hear|jatszd/.test(t2) && ms.length > 1;
        return [...playOnce ? [{ type: "repeat", on: false }] : loopWord ? rep : [], { type: "practice_range", from: lo, to }, { type: "play" }];
      }
      return [{ type: "play_section", index: lo }, { type: "play" }];
    }
    if (loopWord) return [...rep, { type: "loop_section", index: f.current }, { type: "play" }];
    if (/from the (top|start|beginning)|restart|start over|elejetol|elol?rol/.test(t2)) return [{ type: "seek", seconds: 0 }, { type: "play" }];
    if (/\b(stop|pause|hold on|wait)\b|allj|szunet|megall/.test(t2)) return [{ type: "pause" }];
    if (/\b(play|start|go|resume)\b|indit|jatszd|mehet|kezd/.test(t2)) return [{ type: "play" }];
    return null;
  }
  function readActions(value, parts) {
    const o = value;
    if (!o || !Array.isArray(o.actions)) return null;
    const index = (v) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v < parts ? v : null;
    const num4 = (v) => typeof v === "number" && Number.isFinite(v) ? v : null;
    const actions = [];
    for (const raw of o.actions.slice(0, 12)) {
      const a = raw;
      switch (a?.type) {
        case "practice_range":
        case "play_range": {
          const from = index(a.from);
          const to = index(a.to ?? a.from);
          if (from !== null && to !== null) actions.push({ type: a.type, from: Math.min(from, to), to: Math.max(from, to) });
          break;
        }
        case "play_section":
        case "loop_section": {
          const i = index(a.index);
          if (i !== null) actions.push({ type: a.type, index: i });
          break;
        }
        case "loop_bars": {
          const n = num4(a.bars);
          if (n !== null) actions.push({ type: "loop_bars", bars: Math.max(1, Math.min(16, Math.round(n))) });
          break;
        }
        case "seek": {
          const s = num4(a.seconds);
          if (s !== null) actions.push({ type: "seek", seconds: Math.max(0, s) });
          break;
        }
        case "speed_percent":
        case "speed_delta_percent":
        case "tempo_delta_bpm":
        case "tempo_target_bpm":
        case "subdivision": {
          const v = num4(a.value);
          if (v !== null) actions.push({ type: a.type, value: v });
          break;
        }
        case "lead_in":
        case "repeat":
        case "click":
        case "drums":
          actions.push({ type: a.type, on: !!a.on });
          break;
        case "shift_beat": {
          const n = num4(a.beats);
          if (n !== null && n !== 0) actions.push({ type: "shift_beat", beats: Math.max(-3, Math.min(3, Math.round(n))) });
          break;
        }
        case "identify":
          if (typeof a.q === "string" && a.q.trim()) actions.push({ type: "identify", q: a.q.slice(0, 120) });
          break;
        case "loop_off":
        case "play":
        case "pause":
        case "reset":
          actions.push({ type: a.type });
          break;
      }
    }
    return { actions, reply: typeof o.reply === "string" ? o.reply.slice(0, 300) : "" };
  }

  // src/commands/run.ts
  function songFacts(s) {
    const map = s.song?.map;
    const time = s.player?.state().t ?? 0;
    if (!map?.found) return { parts: [], current: 0, time };
    return {
      parts: map.sections.map((x) => ({ label: x.label, start: timeOfBeat(map, x.startBeat) })),
      current: sectionIndexAt(map, nearestBeat(map, time)),
      time
    };
  }
  function shiftBeat(s, beats) {
    const song = s.song;
    if (!song?.map.found) return false;
    const map = song.map;
    if (song.fixes.anchors.length) {
      s.setFixes({ ...song.fixes, anchors: song.fixes.anchors.map((p) => ({ ...p, t: timeOfBeat(map, p.beat + beats) })) });
    } else {
      const n = nearestBeat(map, s.player?.state().t ?? 0);
      const bar = map.bars[Math.max(0, barIndexOf(map, n))];
      if (!bar) return false;
      s.setFixes(setOne(song.analysis, song.fixes, timeOfBeat(map, bar.beat + beats)).fixes);
    }
    return true;
  }
  function run(s, actions, hooks) {
    const done = [];
    const song = s.song;
    if (!song || !s.player) return done;
    const found = () => !!s.song?.map.found;
    const time = () => s.player?.state().t ?? 0;
    const speed = (pct) => {
      s.setSpeed(pct);
      done.push(t("didSpeed", s.speed));
    };
    const loopParts = (from, to) => {
      const parts = s.song.map.sections;
      const a = parts[from];
      const b = parts[to];
      if (!a || !b) return;
      s.setLoop({ from: a.startBeat, to: b.endBeat });
      s.seek(timeOfBeat(s.song.map, a.startBeat));
      done.push(t("didLoop", from === to ? shownName(a) : `${shownName(a)} → ${shownName(b)}`));
    };
    for (const a of actions) {
      const map = s.song.map;
      switch (a.type) {
        case "practice_range":
          if (found()) loopParts(a.from, a.to);
          break;
        case "play_range":
          if (!found()) break;
          s.setPrefs({ repeat: false });
          loopParts(a.from, a.to);
          break;
        case "loop_section":
          if (found()) loopParts(a.index, a.index);
          break;
        case "play_section": {
          const part = found() ? map.sections[a.index] : void 0;
          if (!part) break;
          s.setLoop(null);
          s.seek(timeOfBeat(map, part.startBeat));
          done.push(t("didPart", shownName(part)));
          break;
        }
        case "loop_bars": {
          if (!found()) break;
          const n = Math.max(1, Math.min(16, a.bars));
          const [from, to] = barRange(map, time(), n);
          s.setLoop({ from: nearestBeat(map, from), to: nearestBeat(map, to) });
          s.seek(from);
          done.push(t("didLoopBars", n));
          break;
        }
        case "seek":
          s.seek(a.seconds);
          if (!a.seconds) done.push(t("didStart"));
          break;
        case "speed_percent":
          speed(a.value);
          break;
        case "speed_delta_percent":
          speed(s.speed + a.value);
          break;
        case "tempo_delta_bpm":
        case "tempo_target_bpm": {
          if (!found()) break;
          const bpm = localBpm(map, time());
          const want = a.type === "tempo_target_bpm" ? a.value : bpm * (s.speed / 100) + a.value;
          speed(Math.round(want / bpm * 100));
          break;
        }
        case "subdivision":
          if (![1, 2, 3, 4].includes(a.value)) break;
          s.setPrefs({ sub: a.value });
          done.push(t("didSub", a.value));
          break;
        case "click":
          s.setPrefs({ click: a.on });
          done.push(t(a.on ? "didClickOn" : "didClickOff"));
          break;
        case "lead_in":
          s.setPrefs({ leadIn: a.on ? 2 : 0 });
          done.push(t(a.on ? "didLeadOn" : "didLeadOff"));
          break;
        case "repeat":
          s.setPrefs({ repeat: a.on });
          break;
        case "drums":
          if (!s.hasAlt) done.push(t("noAlt"));
          else {
            void s.setDrums(a.on);
            done.push(t(a.on ? "didDrumsOn" : "didDrumsOff"));
          }
          break;
        case "shift_beat":
          if (shiftBeat(s, a.beats)) done.push(t(a.beats > 0 ? "didLater" : "didEarlier"));
          break;
        case "loop_off":
          s.setLoop(null);
          done.push(t("loopOff"));
          break;
        case "play":
          if (!s.player.playing) void s.togglePlay();
          break;
        case "pause":
          if (s.player.playing) void s.togglePlay();
          done.push(t("didPause"));
          break;
        case "reset":
          s.setLoop(null);
          s.setSpeed(100);
          done.push(t("didReset"));
          break;
        case "identify":
          hooks.identify(a.q);
          break;
        case "missing":
          done.push(t("noPart", sectionName(a.label, false)));
          break;
      }
    }
    return done;
  }
  function claudePrompt(s, text3) {
    const song = s.song;
    const map = song.map;
    const time = s.player?.state().t ?? 0;
    const context = {
      sections: map.found ? map.sections.map((x, i) => ({
        index: i,
        label: x.label,
        start: +timeOfBeat(map, x.startBeat).toFixed(1),
        end: +timeOfBeat(map, x.endBeat).toFixed(1)
      })) : [],
      currentSectionIndex: map.found ? sectionIndexAt(map, nearestBeat(map, time)) : 0,
      now: +time.toFixed(1),
      songBpm: map.found ? +localBpm(map, time).toFixed(1) : null,
      speedPercent: s.speed,
      playing: !!s.player?.playing,
      repeat: s.prefs.repeat,
      leadIn: s.prefs.leadIn > 0,
      click: s.prefs.click,
      subdivision: s.prefs.sub,
      drumlessAvailable: s.hasAlt,
      drumsOn: s.drums
    };
    return `You are the voice control of a drum practice player. An 11-year-old drummer speaks a command, in English or Hungarian, through speech-to-text, so expect typos, filler words and missing punctuation. Work out what he wants and turn it into actions.

Player state: ${JSON.stringify(context)}
Command: ${JSON.stringify(text3.slice(0, 300))}

Actions (use as many as needed, in order):
{"type":"practice_range","from":i,"to":j}  practise sections i..j (inclusive, by index); repeats if repeat is on
{"type":"play_range","from":i,"to":j}  play sections i..j once, then stop
{"type":"play_section","index":i}  jump to a section and keep playing the song
{"type":"loop_bars","bars":n}  practise n bars from the current bar
{"type":"loop_off"}  {"type":"repeat","on":bool}  {"type":"lead_in","on":bool} (start 2 bars early)
{"type":"seek","seconds":n}  {"type":"play"}  {"type":"pause"}  {"type":"reset"} (back to normal: no loop, 100% speed)
{"type":"speed_percent","value":50-125}  {"type":"tempo_delta_bpm","value":n}  {"type":"tempo_target_bpm","value":n}
{"type":"subdivision","value":1|2|3|4}  {"type":"click","on":bool}  {"type":"drums","on":bool} (switch to the drumless version)
{"type":"shift_beat","beats":n}  move bar 1 of the beat grid n beats later (negative = earlier)
{"type":"identify","q":"song name and artist"}  when he tells you what song this is

Rules:
- Ordinals count sections with the same label: "first verse" is the first section labelled Verse, "last chorus" is the last Chorus.
- Several sections ("the first verse with the first chorus", "az első verze és refrén") mean one range from the earliest to the latest section mentioned.
- "This", "this part", "here", "ezt" mean the current section. "The next chorus" means the next one after the current position.
- Practising or looping implies repeat on, unless he says once or egyszer.
- "Slower/faster by N BPM", "a couple of bpms" change playback speed: use tempo_delta_bpm ("a couple" = 2, "a bit" = 2). "Half speed" = 50%.
- Add {"type":"play"} after choosing a part to practise or play unless he asks to wait or stop.
- If something he asks for does not exist in the section list, do nothing for that part and say so.

Reply with JSON only: {"actions":[...],"reply":"short friendly confirmation in the language of the command"}. If the command is unclear, return no actions and ask one short question in "reply".`;
  }

  // src/ui/say.ts
  var EXAMPLES = ["eg1", "eg2", "eg3", "eg4", "eg5", "eg6"];
  var SaySheet = class {
    constructor(session, hooks) {
      this.session = session;
      this.hooks = hooks;
      const d = this.dialog;
      d.addEventListener("close", () => {
        this.listening?.stop();
        this.listening = null;
        this.busy = false;
      });
      $("sayForm").addEventListener("submit", (e) => {
        e.preventDefault();
        void this.command($("sayInput").value);
      });
      $("bMic").onclick = () => this.talk();
    }
    listening = null;
    sample = null;
    busy = false;
    get dialog() {
      return $("dSay");
    }
    async prepare() {
      await prepareVoice();
      this.sample = await capability("sample");
      this.paintMic();
    }
    open() {
      const input = $("sayInput");
      input.value = "";
      input.placeholder = t("sayPlaceholder");
      this.note("");
      this.paintMic();
      $("sayExamples").replaceChildren(
        ...EXAMPLES.map((k) => h("button", { type: "button", class: "chip", onclick: () => void this.command(t(k)) }, t(k)))
      );
      this.dialog.showModal();
    }
    paintMic() {
      const mic = $("bMic");
      mic.hidden = !canListen();
      mic.classList.toggle("live", !!this.listening);
      mic.replaceChildren(icon("mic"), h("span", {}, t(this.listening ? "micStop" : "mic")));
      $("micTip").hidden = canListen();
    }
    note(text3, warn = false) {
      const el = $("sayNote");
      setText(el, text3);
      el.classList.toggle("warn", warn);
    }
    talk() {
      if (this.listening) {
        this.listening.stop();
        return;
      }
      const input = $("sayInput");
      let heard = "";
      this.note(t("listening"));
      this.listening = listen(this.session.prefs.lang, {
        text: (value, final) => {
          input.value = value;
          if (final) heard = value;
        },
        end: (failed) => {
          this.listening = null;
          this.paintMic();
          if (heard && this.dialog.open) void this.command(heard);
          else this.note(failed ? t("micFail") : "", failed);
        }
      });
      this.paintMic();
    }
    finish(actions, reply = "") {
      this.dialog.close();
      const done = run(this.session, actions, this.hooks);
      const text3 = reply || done.join(" · ") || (actions.some((a) => a.type === "identify") ? "" : t("didDone"));
      if (text3) toast(text3, void 0, 4e3);
    }
    async command(raw) {
      const text3 = raw.trim();
      if (!text3 || this.busy || !this.session.song || !this.session.player) return;
      $("sayInput").value = text3;
      const local = parseCommand(text3, songFacts(this.session));
      if (local && (isSimple(text3) || local[0]?.type === "identify")) return this.finish(local);
      if (this.sample) {
        this.busy = true;
        this.note(t("thinking"));
        const song = this.session.song;
        try {
          const answer = readActions(await this.sample.json(claudePrompt(this.session, text3), { modelTier: "default" }), song.map.sections.length);
          if (!this.busy || !this.dialog.open || this.session.song !== song) return;
          this.busy = false;
          if (answer && answer.actions.length) return this.finish(answer.actions, answer.reply);
          if (answer?.reply) return this.note(answer.reply, true);
        } catch (e) {
          this.busy = false;
          const code = errorCode(e);
          if (code === "not_granted" || code === "sampling_disabled" || code === "capability_disabled" || code === "capability_removed") this.sample = null;
          if (!this.dialog.open) return;
        }
      }
      if (local) return this.finish(local);
      this.note(t("notUnderstood"), true);
    }
  };

  // src/cloud/drive.ts
  var SERVER2 = "Google Drive";
  var AUDIO = /^(mp3|wav|flac|ogg|oga|m4a|aac|aif|aiff|opus|webm|wma)$/i;
  function driveError(e) {
    const c = errorCode(e);
    if (c === "needs_reauth") return "driveReconnect";
    if (c === "server_not_connected" || c === "server_not_found" || c === "selection_required") return "driveNotConnected";
    if (["blocked_by_policy", "approval_required", "consent_required", "not_granted", "capability_disabled", "capability_removed", "not_in_manifest"].includes(c))
      return "driveDenied";
    if (c === "rate_limited") return "driveBusy";
    if (c === "response_too_large") return "driveTooBig";
    return "driveFail";
  }
  async function listDrive(mcp, search2, pageToken = "") {
    let query = "mimeType contains 'audio/' and trashed = false";
    if (search2) query += ` and title contains '${search2.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
    const input = { query, pageSize: 40, excludeContentSnippets: true, ...pageToken ? { pageToken } : {} };
    const p = payloadOf(await mcp.callTool(SERVER2, "search_files", input, { cache: false }));
    if (!p) throw { code: "upstream_error" };
    const files = (Array.isArray(p.files) ? p.files : []).map((f) => f).filter((f) => typeof f.id === "string" && typeof f.title === "string").filter((f) => AUDIO.test(String(f.fileExtension ?? String(f.title).split(".").pop())) || /^audio\//.test(String(f.mimeType))).map((f) => ({ id: f.id, name: f.title.slice(0, 200), size: Number(f.fileSize) || 0 }));
    return { files, next: typeof p.nextPageToken === "string" ? p.nextPageToken : "" };
  }
  async function downloadDrive(mcp, file) {
    const p = payloadOf(await mcp.callTool(SERVER2, "download_file_content", { fileId: file.id }, { cache: false }));
    if (!p || typeof p.content !== "string") throw { code: "response_too_large" };
    const bytes = Uint8Array.from(atob(p.content), (c) => c.charCodeAt(0));
    return new File([bytes], file.name, { type: typeof p.mimeType === "string" && /^audio\//.test(p.mimeType) ? p.mimeType : "audio/mpeg" });
  }

  // src/ui/songs.ts
  var size = (n) => n ? `${(n / 1048576).toFixed(1)} MB` : "";
  var SongsSheet = class {
    constructor(session, list2, openCard) {
      this.session = session;
      this.list = list2;
      this.openCard = openCard;
      const d = this.dialog;
      d.addEventListener("close", () => {
        this.request++;
        this.showDrive(false);
      });
      const file = $("file");
      $("bAdd").onclick = () => {
        this.wanted = null;
        file.click();
      };
      file.addEventListener("cancel", () => this.wanted = null);
      file.onchange = () => {
        const files = Array.from(file.files ?? []);
        file.value = "";
        const known2 = this.wanted;
        this.wanted = null;
        if (!files.length) return;
        d.close();
        void this.session.addFiles(files, known2 ? { known: known2 } : {}).then((id) => this.check(known2, id));
      };
      $("bDrive").onclick = () => {
        this.showDrive(true);
        if (!this.files.length) void this.look(false);
      };
      $("bDriveBack").onclick = () => this.showDrive(false);
      $("driveForm").addEventListener("submit", (e) => {
        e.preventDefault();
        this.search = $("driveQ").value.trim();
        void this.look(false);
      });
      $("bDriveMore").onclick = () => void this.look(true);
      $("bAbout").onclick = () => {
        d.close();
        this.openCard();
      };
    }
    covers = /* @__PURE__ */ new Map();
    mcp = null;
    files = [];
    next = "";
    search = "";
    driveNote = "";
    driveBusy = false;
    getting = "";
    request = 0;
    /** The song from another device whose file is being picked. */
    wanted = null;
    /** He asked for one song and another file came: say so. */
    check(known2, id) {
      if (known2 && id && id !== known2.id) toast(t("otherFile"), void 0, 8e3, true);
    }
    get dialog() {
      return $("dSongs");
    }
    async prepare() {
      this.mcp = await capability("mcp");
      this.render();
    }
    async open() {
      await this.session.refreshList();
      this.showDrive(false);
      this.render();
      this.dialog.showModal();
    }
    showDrive(on) {
      $("songsPane").hidden = on;
      $("drivePane").hidden = !on;
      $("hSongs").textContent = t(on ? "fromDrive" : "songsTitle");
    }
    cover(id, title, cover) {
      if (!cover) return h("span", { class: "cover", "aria-hidden": "true" }, title.slice(0, 1).toUpperCase());
      let url = this.covers.get(id);
      if (!url) this.covers.set(id, url = URL.createObjectURL(cover));
      return h("span", { class: "cover" }, h("img", { src: url, alt: "" }));
    }
    render() {
      this.renderStatic();
      const s = this.session;
      const current = s.song?.record.id;
      const sub = (artist, duration) => [artist || t("unknownArtist"), duration ? formatTime(duration) : ""].filter(Boolean).join(" · ");
      const trash = (id, title, here) => h("button", { type: "button", class: "btn icon", "aria-label": t("removeSong", title), onclick: () => void this.remove(id, title, here) }, icon("trash"));
      const row = (id, title, subline, cover) => {
        const open = h(
          "button",
          {
            type: "button",
            class: "song",
            "data-song": id,
            "aria-current": id === current ? "true" : void 0,
            onclick: () => {
              this.dialog.close();
              if (id !== current || s.status.kind === "error") void s.open(id, true);
            }
          },
          this.cover(id, title, cover),
          h("span", { class: "info" }, h("b", {}, title), h("small", {}, id === current ? `${t("nowPlaying")} · ${subline}` : subline))
        );
        return h("li", {}, open, id !== DEMO_ID && trash(id, title, true));
      };
      const away = (r) => {
        const pick = h(
          "button",
          {
            type: "button",
            class: "song away",
            "data-song": r.id,
            onclick: () => {
              this.wanted = r;
              $("file").click();
            }
          },
          h("span", { class: "cover", "aria-hidden": "true" }, icon("device")),
          h("span", { class: "info" }, h("b", {}, r.title), h("small", {}, sub(r.artist, r.duration)), h("small", { class: "nothere" }, t("notHere")))
        );
        const drive = r.drive && this.mcp ? h("button", { type: "button", class: "btn wide", "data-drive": r.drive, disabled: !!this.getting, onclick: () => void this.fetch(r) }, icon("getcloud"), h("span", {}, this.getting === r.title ? t("driveGetting", r.title) : t("getDrive"))) : false;
        return h("li", { class: "away" }, pick, trash(r.id, r.title, false), drive);
      };
      const list2 = $("songList");
      const focused = Array.from(list2.querySelectorAll("button")).indexOf(document.activeElement);
      list2.replaceChildren(
        row(DEMO_ID, t("demoTitle"), t("demoArtist")),
        ...s.songs.filter((r) => r.id !== DEMO_ID).map((r) => row(r.id, r.title, sub(r.artist, r.duration), r.cover)),
        ...this.list.elsewhere().map(away)
      );
      if (focused >= 0) list2.querySelectorAll("button")[focused]?.focus();
    }
    renderStatic() {
      $("bDrive").hidden = !this.mcp;
      const about = $("bAbout");
      about.hidden = !this.session.song || this.session.song.record.id === DEMO_ID;
      setText($("addHint"), t(this.list.sharing ? "addHintShared" : "addHint"));
    }
    async remove(id, title, here) {
      const shared = this.list.sharing;
      if (!await ask(t(!here ? "removeElsewhereAsk" : shared ? "removeListAsk" : "removeAsk", title), "remove", true)) return;
      if (here) await this.session.remove(id);
      await this.list.remove(id);
      this.render();
    }
    /** One tap on a song that came from Drive on another device. */
    async fetch(r) {
      const mcp = this.mcp;
      if (!mcp || !r.drive || this.getting) return;
      this.getting = r.title;
      this.render();
      try {
        const drive = { id: r.drive, name: r.driveName || `${r.title}.${r.ext.toLowerCase() || "mp3"}` };
        const file = await downloadDrive(mcp, { ...drive, size: r.size });
        this.getting = "";
        this.dialog.close();
        this.check(r, await this.session.addFiles([file], { from: drive, known: r }));
      } catch (e) {
        console.warn(e);
        this.getting = "";
        toast(t(errorCode(e) ? driveError(e) : "driveTooBig"), void 0, 7e3, true);
        this.render();
      }
    }
    async look(more) {
      const mcp = this.mcp;
      if (!mcp) return;
      const my = ++this.request;
      this.driveBusy = true;
      this.driveNote = "";
      if (!more) this.files = [];
      this.renderDrive();
      try {
        const page2 = await listDrive(mcp, this.search, more ? this.next : "");
        if (my !== this.request) return;
        this.files = more ? [...this.files, ...page2.files] : page2.files;
        this.next = page2.next;
        this.driveNote = this.files.length ? "" : "driveEmpty";
      } catch (e) {
        if (my !== this.request) return;
        this.driveNote = driveError(e);
      }
      this.driveBusy = false;
      this.renderDrive();
    }
    renderDrive() {
      const note = $("driveNote");
      const text3 = this.getting ? t("driveGetting", this.getting) : this.driveBusy ? t("driveLoading") : this.driveNote ? t(this.driveNote) : "";
      note.classList.toggle("warn", !this.getting && !this.driveBusy && !!this.driveNote && this.driveNote !== "driveEmpty");
      setText(note, text3);
      $("bDriveMore").hidden = !this.next || this.driveBusy;
      $("driveList").replaceChildren(
        ...this.files.map(
          (f) => h(
            "li",
            {},
            h(
              "button",
              { type: "button", class: "song", disabled: !!this.getting, onclick: () => void this.take(f) },
              h("span", { class: "cover", "aria-hidden": "true" }, icon("note")),
              h("span", { class: "info" }, h("b", {}, f.name), h("small", {}, size(f.size)))
            )
          )
        )
      );
    }
    async take(f) {
      const mcp = this.mcp;
      if (!mcp || this.getting) return;
      const my = ++this.request;
      this.getting = f.name;
      this.driveNote = "";
      this.renderDrive();
      try {
        const file = await downloadDrive(mcp, f);
        this.getting = "";
        if (my !== this.request) return;
        this.dialog.close();
        await this.session.addFiles([file], { from: { id: f.id, name: f.name } });
      } catch (e) {
        console.warn(e);
        this.getting = "";
        if (my !== this.request) return;
        this.driveNote = errorCode(e) ? driveError(e) : "driveTooBig";
        if (!this.dialog.open) toast(t(this.driveNote));
        this.renderDrive();
      }
    }
  };

  // src/testhooks.ts
  async function renderOffline(spec) {
    const length = Math.ceil(spec.seconds * spec.sampleRate);
    const ctx = new OfflineAudioContext(2, length, spec.sampleRate);
    const merger = ctx.createChannelMerger(2);
    merger.connect(ctx.destination);
    const bus = (channel) => {
      const g = ctx.createGain();
      g.channelCount = 1;
      g.channelCountMode = "explicit";
      g.connect(merger, 0, channel);
      return g;
    };
    const buffer = ctx.createBuffer(1, spec.song.length, spec.sampleRate);
    buffer.getChannelData(0).set(spec.song);
    const analysis = {
      version: "test",
      duration: buffer.duration,
      beats: spec.beats,
      beatConf: spec.beats.map(() => 1),
      bars: spec.beats.flatMap((_, i) => i % 4 === 0 ? [{ beat: i, bpb: 4 }] : []),
      bpm: 0,
      sections: [],
      onsets: spec.beats.map((t2) => ({ t: t2, strength: 1, low: 0.5 })),
      peaks: { pps: 1, low: new Uint8Array(0), high: new Uint8Array(0) }
    };
    const player = new BufferPlayer(ctx, buffer, protectedOnsets(analysis.onsets, spec.sampleRate), async (r) => stretch(r), {
      song: bus(0),
      click: bus(1)
    });
    player.setRate(spec.rate);
    player.setOptions({ countIn: spec.countIn, countEvery: !!spec.countEvery, leadIn: 0, repeat: true });
    player.setClick({ on: true, sub: 1, offset: 0, silentEvery: spec.silentEvery ?? 0 }, true, 1);
    player.setMap(applyFixes(analysis, emptyFixes()));
    player.setLoop(spec.loop);
    if (spec.from !== void 0) player.seek(spec.from);
    const spans = await player.schedule(spec.seconds);
    const out = await ctx.startRendering();
    return { spans, song: out.getChannelData(0), click: out.getChannelData(1) };
  }
  function exposeTestHooks(session, fix, more = {}) {
    if (!new URLSearchParams(location.search).has("test")) return;
    window.__gl = { session, fix, ...more, renderOffline };
  }

  // src/main.ts
  var crashed = false;
  function crash() {
    if (crashed) return;
    crashed = true;
    toast(t("crash"), { label: t("restart"), run: () => location.reload() }, 0);
  }
  addEventListener("error", crash);
  addEventListener("unhandledrejection", crash);
  async function start() {
    const prefs = loadPrefs(welcome() ? "hu" : void 0);
    setLang(prefs.lang);
    const theme = () => document.documentElement.dataset.theme = prefs.theme;
    theme();
    const store = new Store();
    await store.open();
    const session = new Session(store, prefs);
    const maySend = () => prefs.share && told.get();
    let hasDb = false;
    const sync = new FixSync(session, store, {
      lost: (id) => {
        if (session.song?.record.id === id) toast(t("syncLost"), { label: t("useMine"), run: () => void sync.restore(id) }, 15e3);
        else toast(t("syncLost"), void 0, 6e3);
      },
      card: (id) => void card.refresh(id)
    }, maySend);
    const profiles = new Profiles(() => prefs.share, maySend);
    const songList = new SongList(session, store, maySend, () => songs.render());
    const card = new CardSheet(session, store, sync);
    const songs = new SongsSheet(session, songList, () => void card.open());
    const shareLine = () => $("shareNote").hidden = !(hasDb && prefs.share && !told.get());
    const shareSettled = () => {
      told.set();
      shareLine();
      if (!maySend()) return songs.render();
      sync.resume();
      profiles.resume();
      void songList.publish().then(() => songs.render());
    };
    $("bShareOk").onclick = shareSettled;
    const me = new ProgressSheet(profiles, () => hasDb && maySend() === false && prefs.share, shareSettled);
    let sheets;
    const fix = new FixBeat(session, sync);
    const climb = new ClimbUi(session, profiles, () => practice?.render());
    const say = new SaySheet(session, { identify: (q) => void card.open(q) });
    const practice = new Practice(session, {
      openSongs: () => void songs.open(),
      openSections: () => sheets.openSections(),
      openSettings: () => sheets.openSettings(),
      openSpeed: () => sheets.openSpeed(),
      openFix: (tap) => fix.show(tap),
      openMe: () => me.open(),
      openSay: () => say.open(),
      openClimb: () => climb.open(),
      best: (from, to) => climb.bestFor(from, to)
    });
    sheets = new Sheets(session, () => practice.layout(), () => climb.open(), () => hasDb, shareSettled);
    fix.onClose = () => practice.render();
    profiles.on(() => practice.render());
    let shownTheme = prefs.theme;
    let shownLang = prefs.lang;
    session.on((change) => {
      if (change === "prefs" && (prefs.theme !== shownTheme || prefs.lang !== shownLang)) {
        shownTheme = prefs.theme;
        shownLang = prefs.lang;
        theme();
        setLang(prefs.lang);
        practice.wave.restyle();
        me.ring();
        climb.paint();
      }
      if (change === "status" && session.status.kind === "loading") hideToast();
      if (change === "pass") {
        profiles.loopDone();
        return;
      }
      if (change === "edit" || change === "list" || change === "renamed") {
        songs.render();
        return;
      }
      if (change === "status") practice.status();
      if (change === "state") {
        practice.refresh();
        return;
      }
      practice.render();
      if (fix.open) fix.render();
      else if (change !== "status") {
        sheets.render();
        songs.render();
        card.render();
      }
    });
    session.onNotice(({ text: text3 }) => {
      if (text3 === "continuing") toast(t("continuing"), { label: t("fromStart"), run: () => session.seek(0) });
      else if (text3 === "newUsed") toast(t("newUsed"), { label: t("undo"), run: () => void session.undo() }, 8e3);
      else toast(t(text3), void 0, text3 === "beatGuess" ? 6e3 : 4500, text3 !== "beatGuess");
    });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        session.persistNow();
        void profiles.flush();
      } else {
        practice.refresh();
        if (session.player?.playing) void wake();
      }
    });
    addEventListener("pagehide", () => {
      running.left();
      session.persistNow();
      void profiles.flush();
    });
    let lock = null;
    const wake = async () => {
      try {
        if (!lock && navigator.wakeLock) {
          lock = await navigator.wakeLock.request("screen");
          lock.addEventListener("release", () => lock = null);
        }
      } catch {
      }
    };
    let beats = 0;
    let ticked = performance.now();
    let sounded = 0;
    setInterval(() => {
      const playing = !!session.player?.playing;
      profiles.playing = playing;
      const now = performance.now();
      const spent = Math.max(0, Math.min(2, (now - ticked) / 1e3, session.soundTime - sounded));
      ticked = now;
      sounded = session.soundTime;
      if (playing) {
        profiles.tick(spent, session.speed);
        void wake();
        if (++beats % 5 === 0) session.persistNow();
      } else if (session.status.kind === "analysing") void wake();
      else if (lock) void lock.release();
    }, 1e3);
    addEventListener("keydown", (e) => keys(e));
    function keys(e) {
      if (covered() || document.querySelector("dialog[open]") || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target;
      const inField = /^(INPUT|SELECT|TEXTAREA)$/.test(target.tagName);
      const onButton = target.tagName === "BUTTON";
      const act = (run2) => {
        e.preventDefault();
        run2();
      };
      if (e.key === "PageDown") return act(() => void session.togglePlay());
      if (e.key === "PageUp") return act(() => session.seek(session.loop ? session.beatTime(session.loop.from) : 0));
      if (inField) return;
      if (e.key === " " && !onButton) return act(() => void session.togglePlay());
      if (e.key === "ArrowLeft") return act(() => practice.stepBar(-1));
      if (e.key === "ArrowRight") return act(() => practice.stepBar(1));
      if (!prefs.shortcuts) return;
      const k = e.key.toLowerCase();
      if (k === "l") act(() => practice.toggleLoop());
      else if (k === "c") act(() => session.setPrefs({ click: !prefs.click }));
      else if (k === "f" && !$("bFix").disabled) act(() => fix.show());
      else if (k === "m" && !$("bFix").disabled) act(() => void fix.markHere());
      else if (k === "t" && !$("bFix").disabled) act(() => fix.show(true));
      else if (k === "n") act(() => (session.setLoop(null), session.setSpeed(100)));
      else if (k === "d" && session.hasAlt) act(() => void session.setDrums(!session.drums));
      else if (k === "[") act(() => session.setSpeed(session.speed - 2));
      else if (k === "]") act(() => session.setSpeed(session.speed + 2));
    }
    const app = $("app");
    addEventListener("dragover", (e) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      if (!covered()) app.classList.add("dropping");
    });
    addEventListener("dragleave", (e) => {
      if (!e.relatedTarget) app.classList.remove("dropping");
    });
    addEventListener("drop", (e) => {
      if (!e.dataTransfer?.files.length) return;
      e.preventDefault();
      app.classList.remove("dropping");
      if (covered()) return;
      void session.addFiles(Array.from(e.dataTransfer.files));
    });
    exposeTestHooks(session, fix, { profiles, songList, sync, climb });
    practice.layout();
    me.ring();
    void profiles.start();
    void songs.prepare();
    void say.prepare();
    void card.prepare();
    onLock(() => session.player?.pause());
    tellBusy(() => covered() || !!session.player?.playing || session.status.kind === "loading" || session.status.kind === "analysing" || !!document.querySelector("dialog[open]"));
    await session.refreshList();
    await afterWelcome();
    const last = lastSong.get();
    const opened = session.open(last ?? DEMO_ID, !!last);
    void songList.start();
    void arrival("db").then((db) => {
      hasDb = !!db;
      shareLine();
    });
    await opened;
    void sync.start();
    if (welcome()) setTimeout(fetchEngine, 3e3);
  }
  void start();
})();
