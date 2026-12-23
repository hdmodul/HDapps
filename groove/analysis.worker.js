"use strict";
(() => {
  // <define:__ENGINE_FILES__>
  var define_ENGINE_FILES_default = { wasm: { file: "groove_engine.wasm.json", bytes: 2083005, sha256: "9a178089b8d7feaa03c1713a7e2680dd4aea8cd0a860dcf5eea5db0cc753bff3" }, weights: { file: "beat_this_small0.glw.json", bytes: 4563147, sha256: "4fe6e33be2f2dce771e1b01a5662035c58d10a82232172ad92333e0e502ad4ac" } };

  // ../engine/js/engine.ts
  function supportsSimd() {
    const probe = new Uint8Array([
      0,
      97,
      115,
      109,
      1,
      0,
      0,
      0,
      1,
      5,
      1,
      96,
      0,
      1,
      123,
      3,
      2,
      1,
      0,
      10,
      10,
      1,
      8,
      0,
      65,
      0,
      253,
      15,
      253,
      98,
      11
    ]);
    return typeof WebAssembly === "object" && WebAssembly.validate(probe);
  }
  var PPS = 100;
  var Engine = class _Engine {
    x;
    hasModel = false;
    constructor(x) {
      this.x = x;
    }
    static async create(wasm) {
      if (!supportsSimd()) throw new Error("this browser lacks WebAssembly SIMD");
      const module = wasm instanceof WebAssembly.Module ? wasm : await WebAssembly.compile(wasm);
      const instance = await WebAssembly.instantiate(module, {});
      return new _Engine(instance.exports);
    }
    /** Bytes of linear memory in use; it only ever grows. */
    memoryBytes() {
      return this.x.memory.buffer.byteLength;
    }
    check(code) {
      if (code >= 0) return code;
      const text2 = new Uint8Array(this.x.memory.buffer, this.x.ge_array(8), this.x.ge_array_len(8));
      throw new Error("engine: " + new TextDecoder().decode(text2.slice()));
    }
    /** Copy data into linear memory, call, release. */
    lend(data, call) {
      const bytes = data.byteLength;
      const ptr = this.x.ge_alloc(bytes);
      new Uint8Array(this.x.memory.buffer, ptr, bytes).set(new Uint8Array(data.buffer, data.byteOffset, bytes));
      try {
        return call(ptr);
      } finally {
        this.x.ge_free(ptr, bytes);
      }
    }
    floats() {
      return new Float32Array(this.x.memory.buffer, this.x.ge_array(0), this.x.ge_array_len(0)).slice();
    }
    loadModel(weights) {
      const bytes = weights instanceof Uint8Array ? weights : new Uint8Array(weights);
      this.lend(bytes, (p) => this.check(this.x.ge_load_model(p, bytes.byteLength)));
      this.hasModel = true;
    }
    get modelLoaded() {
      return this.hasModel;
    }
    startSong(sampleRate) {
      this.check(this.x.ge_song_new(sampleRate));
    }
    push(samples) {
      this.lend(samples, (p) => this.check(this.x.ge_song_push(p, samples.length)));
    }
    /** Spectrogram, hits and waveform; returns the number of network pieces (30 s each). */
    prepare() {
      return this.check(this.x.ge_song_prepare());
    }
    chunkInput(i) {
      this.check(this.x.ge_chunk_input(i));
      return this.floats();
    }
    runModel(mel) {
      this.lend(mel, (p) => this.check(this.x.ge_model_run(p, mel.length)));
      return this.floats();
    }
    runChunk(i) {
      this.check(this.x.ge_run_chunk(i));
    }
    putChunk(i, logits) {
      this.lend(logits, (p) => this.check(this.x.ge_put_chunk(i, p, logits.length)));
    }
    /** The signal-processing pass, available right after prepare(). */
    quick() {
      this.check(this.x.ge_quick());
      return this.result();
    }
    /** The final analysis; every piece must have been run or put. */
    finish() {
      this.check(this.x.ge_finish());
      return this.result();
    }
    result() {
      const buf = this.x.memory.buffer;
      const len = (id) => this.x.ge_array_len(id);
      const at = (id) => this.x.ge_array(id);
      const text2 = new TextDecoder().decode(new Uint8Array(buf, at(7), len(7)).slice());
      const summary = JSON.parse(text2);
      const bars = new Uint32Array(buf, at(3), len(3));
      const hits = new Float64Array(buf, at(4), len(4));
      return {
        version: summary.version,
        duration: summary.duration,
        bpm: summary.bpm,
        beats: Array.from(new Float64Array(buf, at(1), len(1))),
        beatConf: Array.from(new Float32Array(buf, at(2), len(2))),
        bars: Array.from({ length: bars.length / 2 }, (_, i) => ({ beat: bars[2 * i], bpb: bars[2 * i + 1] })),
        sections: summary.sections,
        onsets: Array.from({ length: hits.length / 3 }, (_, i) => ({ t: hits[3 * i], strength: hits[3 * i + 1], low: hits[3 * i + 2] })),
        peaks: { pps: PPS, low: new Uint8Array(buf, at(5), len(5)).slice(), high: new Uint8Array(buf, at(6), len(6)).slice() }
      };
    }
  };
  async function analyze(engine, samples, sampleRate, o = {}) {
    const step = async (stage, fraction) => {
      if (o.cancelled?.()) throw new Error("cancelled");
      o.progress?.(stage, fraction);
      await o.pause?.();
      if (o.cancelled?.()) throw new Error("cancelled");
    };
    engine.startSong(sampleRate);
    const BLOCK = 1 << 19;
    for (let i = 0; i < samples.length; i += BLOCK) {
      engine.push(samples.subarray(i, i + BLOCK));
      await step("listen", Math.min(1, (i + BLOCK) / samples.length) * 0.5);
    }
    const chunks = engine.prepare();
    await step("listen", 0.8);
    const quick = engine.quick();
    o.quick?.(quick);
    await step("listen", 1);
    if (!engine.modelLoaded) return quick;
    let next = 0;
    let done = 0;
    const finished = async () => {
      done++;
      await step("beat", done / chunks);
    };
    const local = async () => {
      while (next < chunks) {
        engine.runChunk(next++);
        await finished();
        await new Promise((r) => setTimeout(r, 0));
      }
    };
    const remote = (run2) => async () => {
      while (next < chunks) {
        const i = next++;
        const mel = engine.chunkInput(i);
        let logits;
        try {
          logits = await run2(mel);
        } catch {
          engine.runChunk(i);
          await finished();
          return;
        }
        engine.putChunk(i, logits);
        await finished();
      }
    };
    await Promise.all([...(o.helpers ?? []).map((h) => remote(h)()), local()]);
    await step("parts", 0);
    const final = engine.finish();
    await step("parts", 1);
    return final;
  }

  // src/analysis/engine-files.ts
  var ENGINE_FILES = define_ENGINE_FILES_default;
  async function text(url, expected, cache, on) {
    const r = await fetch(url, { cache });
    if (!r.ok) throw new Error(`${url}: ${r.status}`);
    if (!r.body || !on) return r.text();
    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    const parts = [];
    let got = 0;
    for (; ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      parts.push(decoder.decode(value, { stream: true }));
      on(Math.min(1, got / (expected * 4 / 3 + 200)));
    }
    parts.push(decoder.decode());
    return parts.join("");
  }
  function bytesOf(base64) {
    const from = Uint8Array.fromBase64;
    if (from) return from(base64);
    const s = atob(base64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function shelf(mode, run2) {
    return new Promise((resolve) => {
      try {
        const open = indexedDB.open("gl2_engine", 1);
        open.onupgradeneeded = () => open.result.createObjectStore("files");
        open.onerror = () => resolve(void 0);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction("files", mode);
          const req = run2(tx.objectStore("files"));
          tx.oncomplete = () => {
            db.close();
            resolve(req ? req.result : void 0);
          };
          tx.onabort = () => {
            db.close();
            resolve(void 0);
          };
        };
      } catch {
        resolve(void 0);
      }
    });
  }
  async function engineFile(want, on) {
    const kept = await shelf("readonly", (s) => s.get(want.file));
    if (kept?.sha256 === want.sha256 && kept.bytes.length === want.bytes) return kept.bytes;
    for (const cache of ["default", "reload"]) {
      const packed = JSON.parse(await text(want.file, want.bytes, cache, on));
      if (packed.sha256 !== want.sha256 || !packed.base64) continue;
      const bytes = bytesOf(packed.base64);
      if (bytes.length !== want.bytes) continue;
      await shelf("readwrite", (s) => void s.put({ sha256: want.sha256, bytes }, want.file));
      return bytes;
    }
    throw new Error(`${want.file}: not the file this build expects`);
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
      let h = 0;
      for (; i < end; i++) {
        const v = x[i];
        lp1 += a * (v - lp1);
        lp2 += a * (lp1 - lp2);
        const al = Math.abs(lp2);
        const ah = Math.abs(v - lp2);
        if (al > l) l = al;
        if (ah > h) h = ah;
      }
      lo[b] = l;
      hi[b] = h;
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
  function refineAttack(x, sr, from, to) {
    const step = Math.max(1, Math.round(sr / 1e3));
    const s0 = Math.max(1, Math.floor(from * sr));
    const s1 = Math.min(x.length, Math.ceil(to * sr));
    const env = [];
    for (let s = s0; s + step <= s1; s += step) {
      let e = 0;
      for (let i = s; i < s + step; i++) {
        const v = x[i];
        const d = v - x[i - 1];
        e += v * v + d * d;
      }
      env.push(Math.sqrt(e / step));
    }
    if (env.length < 3) return Math.max(0, from);
    let best = 0;
    let bestAt = 0;
    for (let k2 = 0; k2 < env.length; k2++) {
      const prev = k2 >= 3 ? (env[k2 - 1] + env[k2 - 2] + env[k2 - 3]) / 3 : env[0];
      const rise = env[k2] - prev;
      if (rise > best) {
        best = rise;
        bestAt = k2;
      }
    }
    if (best <= 0) return (from + to) / 2;
    const floor = bestAt >= 4 ? Math.min(env[bestAt - 4], env[bestAt - 3]) : 0;
    const threshold = floor + (env[bestAt] - floor) * 0.2;
    let k = bestAt;
    while (k > 0 && env[k - 1] > threshold) k--;
    return (s0 + k * step) / sr;
  }
  function pickOnsets(x, sr, o, oLow, oHigh, hop) {
    const fr = sr / hop;
    const sorted = Float32Array.from(o).sort();
    const top = sorted[Math.floor(sorted.length * 0.98)] || 1e-6;
    const thr = Math.max(top * 0.12, 0.05);
    const out = [];
    const minGap = 0.05;
    for (let i = 1; i < o.length - 1; i++) {
      const v = o[i];
      if (v < thr || v < o[i - 1] || v <= o[i + 1]) continue;
      const t = refineAttack(x, sr, (i - 1.2) / fr, (i + 1.5) / fr);
      const strength = Math.min(1, v / top);
      const l = oLow[i] + 1e-9;
      const low = l / (l + oHigh[i] + 1e-9);
      const last = out[out.length - 1];
      if (last && t - last.t < minGap) {
        if (strength > last.strength) out[out.length - 1] = { t: Math.max(0, t), strength, low };
        continue;
      }
      out.push({ t: Math.max(0, t), strength, low });
    }
    return out;
  }
  function beatConfidence(beats, onsets, window = 0.07) {
    let j = 0;
    return beats.map((b) => {
      while (j < onsets.length && onsets[j].t < b - window) j++;
      let best = 0;
      for (let k = j; k < onsets.length && onsets[k].t <= b + window; k++) {
        const s = onsets[k].strength * (1 - Math.abs(onsets[k].t - b) / (window * 2));
        if (s > best) best = s;
      }
      return Math.min(1, best * 1.6);
    });
  }
  function resample(x, from, to) {
    if (from === to) return x;
    const half = 16;
    const phases = 256;
    const cutoff = Math.min(1, to / from) * 0.94;
    const table = new Float32Array(phases * 2 * half);
    for (let p = 0; p < phases; p++) {
      let sum = 0;
      for (let k = 0; k < 2 * half; k++) {
        const d = k - half + 1 - p / phases;
        const sinc = d === 0 ? cutoff : Math.sin(Math.PI * cutoff * d) / (Math.PI * d);
        const w = 0.5 + 0.5 * Math.cos(Math.PI * d / half);
        table[p * 2 * half + k] = sinc * w;
        sum += sinc * w;
      }
      for (let k = 0; k < 2 * half; k++) table[p * 2 * half + k] /= sum;
    }
    const n = Math.floor(x.length * to / from);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i * from / to;
      const at = Math.floor(t);
      const row = Math.floor((t - at) * phases) * 2 * half;
      let v = 0;
      for (let k = 0; k < 2 * half; k++) {
        const s = at + k - half + 1;
        if (s >= 0 && s < x.length) v += x[s] * table[row + k];
      }
      out[i] = v;
    }
    return out;
  }

  // src/analysis/legacy.ts
  var LEGACY_VERSION = "legacy-1";
  function frames(x, sr) {
    const hop = 512;
    const n = Math.floor(x.length / hop);
    const eA = new Float32Array(n);
    const eL = new Float32Array(n);
    const eH = new Float32Array(n);
    const z = new Float32Array(n);
    const aL = 1 - Math.exp(-2 * Math.PI * 150 / sr);
    const aH = 1 - Math.exp(-2 * Math.PI * 4e3 / sr);
    let lp = 0;
    let lp2 = 0;
    let pv = 0;
    let i = 0;
    for (let f = 0; f < n; f++) {
      let sa = 0;
      let sl = 0;
      let sh = 0;
      let zc = 0;
      for (let j = 0; j < hop; j++, i++) {
        const v = x[i];
        lp += aL * (v - lp);
        lp2 += aH * (v - lp2);
        const h = v - lp2;
        sa += v * v;
        sl += lp * lp;
        sh += h * h;
        if (v >= 0 !== pv >= 0) zc++;
        pv = v;
      }
      eA[f] = sa / hop;
      eL[f] = sl / hop;
      eH[f] = sh / hop;
      z[f] = zc / hop;
    }
    return { hop, fr: sr / hop, n, eA, eL, eH, z };
  }
  function detrend(a, w) {
    const n = a.length;
    const p = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) p[i + 1] = p[i] + a[i];
    const r = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const s = Math.max(0, i - w);
      const e = Math.min(n, i + w + 1);
      r[i] = Math.max(0, a[i] - (p[e] - p[s]) / (e - s));
    }
    return r;
  }
  function onsetFunctions(F) {
    const { n, eA, eL, eH } = F;
    const L = (v) => Math.log(1 + 1e4 * v);
    const o = new Float32Array(n);
    const oL = new Float32Array(n);
    const oH = new Float32Array(n);
    for (let i = 1; i < n; i++) {
      const da = L(eA[i]) - L(eA[i - 1]);
      const dl = L(eL[i]) - L(eL[i - 1]);
      const dh = L(eH[i]) - L(eH[i - 1]);
      oL[i] = Math.max(0, dl);
      oH[i] = Math.max(0, dh);
      o[i] = Math.max(0, da) + 0.7 * Math.max(0, dl) + 0.7 * Math.max(0, dh);
    }
    const w = Math.round(F.fr * 0.25);
    return { o: detrend(o, w), oL: detrend(oL, w), oH: detrend(oH, w) };
  }
  function autocorrelation(o, lag) {
    const l0 = Math.floor(lag);
    const f = lag - l0;
    const n = o.length - l0 - 1;
    if (n <= 0) return 0;
    let s = 0;
    for (let i = 0; i < n; i++) s += o[i] * (o[i + l0] * (1 - f) + o[i + l0 + 1] * f);
    return s / n;
  }
  function phaseBest(o, fr, bpm) {
    const P = 60 * fr / bpm;
    const n = o.length;
    let best = -1;
    let bp = 0;
    for (let ph = 0; ph < P; ph += 0.5) {
      let s = 0;
      let c = 0;
      for (let t = ph; t < n - 1; t += P) {
        const i = Math.round(t);
        s += o[i] + 0.5 * ((o[i - 1] || 0) + (o[i + 1] || 0));
        c++;
      }
      s /= c || 1;
      if (s > best) {
        best = s;
        bp = ph;
      }
    }
    return { score: best, ph: bp };
  }
  function tempo(o, fr) {
    const sc = (b) => {
      const P = 60 * fr / b;
      let s = 0;
      for (let k = 1; k <= 4; k++) s += autocorrelation(o, k * P) / k;
      return s * Math.exp(-0.5 * (Math.log2(b / 118) / 0.85) ** 2);
    };
    let best = -1;
    let bb = 120;
    for (let b = 60; b <= 200; b += 0.5) {
      const s = sc(b);
      if (s > best) {
        best = s;
        bb = b;
      }
    }
    let b2 = bb;
    let bs = -1;
    for (let b = bb - 0.5; b <= bb + 0.5001; b += 0.02) {
      const s = phaseBest(o, fr, b).score;
      if (s > bs) {
        bs = s;
        b2 = b;
      }
    }
    return Math.round(b2 * 10) / 10;
  }
  function downbeatPhase(o, oL, fr, bpm, bpb, oH, eA) {
    const P = 60 * fr / bpm;
    const { ph } = phaseBest(o, fr, bpm);
    const n = o.length;
    const at = (arr, t) => {
      const i = Math.round(t);
      return Math.max(arr[i] || 0, arr[i - 1] || 0, arr[i + 1] || 0);
    };
    const srt = Float32Array.from(oH).sort();
    const big = srt[Math.floor(n * 0.995)] || 0;
    const KL = [];
    const HL = [];
    const G = new Float64Array(bpb);
    for (let j = 0; j < bpb; j++) {
      KL.push([]);
      HL.push([]);
    }
    for (let t = ph; t + bpb * P < n; t += bpb * P)
      for (let j = 0; j < bpb; j++) {
        const tt = t + j * P;
        KL[j].push(at(oL, tt));
        HL[j].push(at(oH, tt));
        const v = at(oH, tt);
        if (v > big) G[j] = G[j] + v - big;
      }
    const med = (a) => {
      const b = a.slice().sort((x, y) => x - y);
      return b.length ? b[b.length >> 1] : 0;
    };
    const nz = (a) => {
      const m = Math.max(...a.map(Math.abs)) || 1;
      return a.map((x) => x / m);
    };
    const k = nz(KL.map(med));
    const h = nz(HL.map(med));
    const g = nz(Array.from(G));
    const q = (j) => (j + bpb) % bpb;
    const score = (j) => bpb === 4 ? k[j] + k[q(j + 2)] - k[q(j + 1)] - k[q(j + 3)] + 0.8 * (h[q(j + 1)] + h[q(j + 3)] - h[j] - h[q(j + 2)]) + 0.35 * k[j] + 0.9 * g[j] : k[j] + 0.9 * g[j] - 0.3 * h[j];
    let bj = 0;
    let bs = -1e9;
    for (let j = 0; j < bpb; j++) {
      const s = score(j);
      if (s > bs) {
        bs = s;
        bj = j;
      }
    }
    if (bpb === 4) {
      const E = Array.from(eA, (v) => Math.log(v + 1e-9));
      const hb = Math.round(2 * P);
      const jump = (j) => {
        const js = [];
        for (let t2 = ph + j * P; t2 < n; t2 += 4 * P) {
          const i = Math.round(t2);
          if (i < hb || i + hb >= n) continue;
          let a = 0;
          let b = 0;
          for (let m = 1; m <= hb; m++) {
            a += E[i - m];
            b += E[i + m - 1];
          }
          js.push((b - a) / hb);
        }
        js.sort((x, y) => y - x);
        const t = js.slice(0, Math.max(1, Math.round(js.length * 0.15)));
        return t.reduce((x, y) => x + y, 0) / (t.length || 1);
      };
      const alt = (bj + 2) % 4;
      if (jump(alt) > jump(bj) * 1.15 + 0.05) bj = alt;
    }
    const bd = bpb * 60 / bpm;
    return (ph + bj * P) / fr % bd;
  }
  function sectionsByBar(F, o, bpm, off, bpb, dur) {
    const bd = bpb * 60 / bpm;
    const fr = F.fr;
    const pick = off > 0.05 * bd;
    const s0 = pick ? off - bd : off;
    const starts = [];
    const feats = [];
    for (let s = s0; s < dur - 0.5 * bd; s += bd) {
      const a = Math.max(0, Math.floor(s * fr));
      const e = Math.min(F.n, Math.floor((s + bd) * fr));
      if (e - a < 4) continue;
      let A = 0;
      let Lw = 0;
      let H = 0;
      let Z = 0;
      let O = 0;
      for (let i = a; i < e; i++) {
        A += F.eA[i];
        Lw += F.eL[i];
        H += F.eH[i];
        Z += F.z[i];
        O += o[i];
      }
      const m = e - a;
      starts.push(s);
      feats.push([Math.log(A / m + 1e-9), Math.log(Lw / (A + 1e-12) + 1e-9), Math.log(H / (A + 1e-12) + 1e-9), Z / m, O / m]);
    }
    const whole = [{ start: 0, end: dur, label: "Song", group: 0, repeated: false }];
    const nb = feats.length;
    if (nb < 6) return whole;
    const D = 5;
    const W = [1.6, 1, 1, 0.7, 0.8];
    for (let d = 0; d < D; d++) {
      let m = 0;
      for (const f of feats) m += f[d];
      m /= nb;
      let v = 0;
      for (const f of feats) v += (f[d] - m) ** 2;
      const sd = Math.max(Math.sqrt(v / nb), 1e-6);
      for (const f of feats) f[d] = (f[d] - m) / sd * W[d];
    }
    const mean = (a, e) => {
      const r = new Array(D).fill(0);
      for (let i = a; i < e; i++) for (let d = 0; d < D; d++) r[d] = r[d] + feats[i][d];
      return r.map((x) => x / Math.max(1, e - a));
    };
    const dist = (p, q2) => Math.sqrt(p.reduce((s, x, i) => s + (x - q2[i]) ** 2, 0));
    const nov = new Float32Array(nb);
    for (let i = 2; i < nb - 1; i++) {
      let d = dist(mean(Math.max(0, i - 4), i), mean(i, Math.min(nb, i + 4)));
      if ((i - (pick ? 1 : 0)) % 4 === 0) d *= 1.2;
      nov[i] = d;
    }
    const vals = Array.from(nov.slice(2, nb - 1));
    const q = [...vals].sort((a, b) => a - b);
    const md = q[q.length >> 1];
    const dv = q.map((x) => Math.abs(x - md)).sort((a, b) => a - b)[q.length >> 1];
    const thr = md + 0.6 * dv;
    const order = [...vals.keys()].map((k) => k + 2).sort((a, b) => nov[b] - nov[a]);
    const acc = [];
    for (const i of order) {
      if (nov[i] < thr) break;
      if (i - (pick ? 1 : 0) < 2 || nb - i < 2) continue;
      if (nov[i] < nov[i - 1] || nov[i] < nov[i + 1]) continue;
      if (acc.some((j) => Math.abs(j - i) < 4)) continue;
      acc.push(i);
    }
    acc.sort((a, b) => a - b);
    const bnd = [0, ...acc, nb];
    const segs = [];
    for (let k = 0; k < bnd.length - 1; k++) {
      const a = bnd[k];
      const e = bnd[k + 1];
      segs.push({
        start: k === 0 ? 0 : Math.max(0, starts[a]),
        end: k === bnd.length - 2 ? dur : starts[e],
        v: mean(a, e),
        c: 0,
        label: ""
      });
    }
    const cl = [];
    for (const s of segs) {
      let bi = -1;
      let b2 = 1e9;
      cl.forEach((c, ci) => {
        const d = dist(c.v, s.v);
        if (d < b2) {
          b2 = d;
          bi = ci;
        }
      });
      if (bi >= 0 && b2 < 1.15) {
        const c = cl[bi];
        c.v = c.v.map((x, qi) => (x * c.n + s.v[qi]) / (c.n + 1));
        c.n++;
        s.c = bi;
      } else {
        s.c = cl.length;
        cl.push({ v: s.v.slice(), n: 1 });
      }
    }
    const multi = cl.map((_, i) => i).filter((i) => cl[i].n > 1).sort((a, b) => cl[b].v[0] - cl[a].v[0]);
    const names = /* @__PURE__ */ new Map();
    if (multi.length) {
      names.set(multi[0], "Chorus");
      if (multi[1] !== void 0) names.set(multi[1], "Verse");
      multi.slice(2).forEach((i) => names.set(i, "Pre-chorus"));
    }
    const es = segs.map((s) => s.v[0]).sort((a, b) => a - b);
    const med = es[Math.floor(es.length / 2)];
    const minE = es[0];
    segs.forEach((s, k) => {
      let l = names.get(s.c);
      if (!l) {
        const e = s.v[0];
        if (k === 0 && e <= med) l = "Intro";
        else if (k === segs.length - 1 && e <= med) l = "Outro";
        else if (e === minE && segs.length > 3) l = "Break";
        else l = multi.length ? "Bridge" : e > med ? "Chorus" : "Verse";
      }
      s.label = l;
    });
    segs.forEach((s, k) => {
      if (s.label === "Bridge" && k > 0 && segs[k + 1]?.label === "Chorus" && segs[k - 1].label === "Intro") s.label = "Verse";
    });
    const out = [];
    for (const s of segs) {
      const p = out[out.length - 1];
      if (p && p.label === s.label) p.end = s.end;
      else out.push({ start: s.start, end: s.end, label: s.label, group: s.c, repeated: cl[s.c].n > 1 });
    }
    return out;
  }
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
  var ANALYSIS_RATE = 44100;
  function analyzeLegacy(input, inputRate, cb = {}) {
    const duration = input.length / inputRate;
    cb.progress?.("listen", 0.05);
    const x = resample(input, inputRate, ANALYSIS_RATE);
    const sr = inputRate === ANALYSIS_RATE ? inputRate : ANALYSIS_RATE;
    const peaks = twoTonePeaks(x, sr);
    const F = frames(x, sr);
    const { o, oL, oH } = onsetFunctions(F);
    const onsets = pickOnsets(x, sr, o, oL, oH, F.hop);
    cb.progress?.("beat", 0.35);
    if (duration < 3 || onsets.length < 8) {
      const e = emptyAnalysis(duration);
      e.peaks = peaks;
      e.onsets = onsets;
      return e;
    }
    const bpm = tempo(o, F.fr);
    const bpb = 4;
    const off = downbeatPhase(o, oL, F.fr, bpm, bpb, oH, F.eA);
    const P = 60 / bpm;
    const first = off - Math.floor((off + 0.03) / P) * P;
    const beats = [];
    for (let i = 0; first + i * P < duration - 0.02; i++) beats.push(Math.max(0, first + i * P));
    const down = (Math.round((off - first) / P) % bpb + bpb) % bpb;
    const bars = [];
    for (let b = down; b < beats.length; b += bpb) bars.push({ beat: b, bpb });
    const base = {
      version: LEGACY_VERSION,
      duration,
      beats,
      beatConf: beatConfidence(beats, onsets),
      bars,
      bpm,
      sections: [{ startBeat: 0, endBeat: beats.length, label: "Song", group: 0, conf: 0 }],
      onsets,
      peaks
    };
    cb.quick?.(base);
    cb.progress?.("parts", 0.75);
    const toBeat = (t) => Math.max(0, Math.min(beats.length, Math.round((t - first) / P)));
    const raw = sectionsByBar(F, o, bpm, off, bpb, duration);
    const sections = [];
    raw.forEach((s, i) => {
      const startBeat = i === 0 ? 0 : toBeat(s.start);
      const endBeat = i === raw.length - 1 ? beats.length : toBeat(s.end);
      if (endBeat <= startBeat) return;
      sections.push({ startBeat, endBeat, label: s.label, group: s.group, conf: s.label === "Song" ? 0 : s.repeated ? 0.5 : 0.3 });
    });
    if (sections.length === 1) sections[0] = { ...sections[0], label: "Song", conf: 0 };
    cb.progress?.("parts", 1);
    return { ...base, sections };
  }

  // src/analysis/protocol.ts
  var ROUGH = "-quick";

  // src/analysis/worker.ts
  var scope = self;
  var HELPER_WAIT = 12e4;
  var dropHelper = null;
  var helperGone = false;
  function runnerFor(port, files) {
    let sent = false;
    return (mel) => new Promise((resolve, reject) => {
      if (helperGone) return reject(new Error("helper gone"));
      const give = (run2) => {
        clearTimeout(timer);
        dropHelper = null;
        run2();
      };
      const lose = () => give(() => reject(new Error("helper gone")));
      const timer = setTimeout(lose, HELPER_WAIT);
      dropHelper = lose;
      port.onmessage = (e) => give(() => e.data.logits ? resolve(e.data.logits) : reject(new Error(e.data.error)));
      if (!sent) port.postMessage({ files: files() });
      sent = true;
      port.postMessage({ mel }, [mel.buffer]);
    });
  }
  async function run(req) {
    const { jobId, samples, sampleRate } = req;
    const post = (m) => scope.postMessage({ jobId, ...m });
    const progress = (stage, fraction) => post({ type: "progress", stage, fraction });
    const legacy = (why2) => {
      const analysis = analyzeLegacy(samples, sampleRate, {
        progress,
        quick: (a) => post({ type: "quick", analysis: a })
      });
      post({ type: "final", analysis, ...why2 ? { fallback: { kind: "old", why: why2 } } : {} });
    };
    if (req.legacy) return legacy();
    let engine;
    const files = [];
    let weightsSoFar = 0;
    let waiting = false;
    let weights;
    try {
      if (!supportsSimd()) return legacy("unsupported");
      weights = engineFile(ENGINE_FILES.weights, (f) => {
        weightsSoFar = f;
        if (waiting) progress("load", f);
      }).catch((err) => {
        console.warn(err);
        return null;
      });
      const wasm = await engineFile(ENGINE_FILES.wasm, (f) => progress("load", f * 0.3));
      engine = await Engine.create(wasm);
      files[0] = wasm;
    } catch (err) {
      console.warn(err);
      return legacy(err instanceof WebAssembly.CompileError ? "unsupported" : "load");
    }
    let early = null;
    let loaded;
    let why = "failed";
    try {
      const analysis = await analyze(engine, samples, sampleRate, {
        progress,
        quick: (a) => {
          early = a.version === "none" ? a : { ...a, version: a.version + ROUGH };
          post({ type: "quick", analysis: early });
        },
        helpers: req.helper ? [runnerFor(req.helper, () => files)] : [],
        // Runs between steps. After the quick grid is out, the network is put in place.
        pause: async () => {
          if (early && loaded === void 0) {
            waiting = true;
            progress("load", weightsSoFar);
            const bytes = await weights;
            waiting = false;
            try {
              if (bytes) {
                engine.loadModel(bytes);
                files[1] = bytes;
              }
            } catch (err) {
              console.warn(err);
            }
            loaded = engine.modelLoaded;
            if (loaded) progress("beat", 0);
            else why = "load";
          }
          await new Promise((r) => setTimeout(r, 0));
        }
      });
      if (engine.modelLoaded) post({ type: "final", analysis });
      else post({ type: "final", analysis: early ?? analysis, fallback: { kind: "rough", why } });
    } catch (err) {
      console.warn(err);
      if (early) post({ type: "final", analysis: early, fallback: { kind: "rough", why: "failed" } });
      else legacy("failed");
    }
  }
  scope.onmessage = (e) => {
    if (e.data.type === "helperGone") {
      helperGone = true;
      dropHelper?.();
      return;
    }
    if (e.data.type === "fetch") {
      const done = () => scope.postMessage({ type: "progress", jobId: 0, stage: "load", fraction: 1 });
      void engineFile(ENGINE_FILES.wasm).then(() => engineFile(ENGINE_FILES.weights)).then(done, done);
      return;
    }
    const { jobId } = e.data;
    void run(e.data).catch((err) => scope.postMessage({ type: "error", jobId, message: String(err) }));
  };
})();
