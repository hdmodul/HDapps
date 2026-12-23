"use strict";
(() => {
  // src/audio/stretch/wsola.ts
  var hopSize = (sampleRate) => Math.round(sampleRate * 0.0174);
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
      const start = k * H;
      while (next < onsets.length && outPos(onsets[next]) + post <= start) next++;
      const nominal = origin + Math.round(start * rate);
      let pos;
      const hit = onsets[next];
      if (hit !== void 0 && start + N > outPos(hit) - pre) {
        pos = hit - (outPos(hit) - start);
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
      if (start < outTo) last = pos;
    }
    return { output: out, prev: last };
  }

  // src/audio/stretch/worker.ts
  var scope = self;
  scope.onmessage = (e) => {
    const { id, request } = e.data;
    try {
      const result = stretch(request);
      scope.postMessage({ id, result }, result.output.map((a) => a.buffer));
    } catch (err) {
      scope.postMessage({ id, error: String(err) });
    }
  };
})();
