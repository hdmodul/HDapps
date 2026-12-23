"use strict";
(() => {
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
      const text = new Uint8Array(this.x.memory.buffer, this.x.ge_array(8), this.x.ge_array_len(8));
      throw new Error("engine: " + new TextDecoder().decode(text.slice()));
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
      const text = new TextDecoder().decode(new Uint8Array(buf, at(7), len(7)).slice());
      const summary = JSON.parse(text);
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

  // src/analysis/model.worker.ts
  var scope = self;
  scope.onmessage = (e) => {
    const port = e.data.port;
    let ready = Promise.reject(new Error("no engine files"));
    ready.catch(() => {
    });
    port.onmessage = async (m) => {
      const { files, mel } = m.data;
      if (files) {
        ready = Engine.create(files[0]).then((engine) => {
          engine.loadModel(files[1]);
          return engine;
        });
        ready.catch(() => {
        });
        return;
      }
      try {
        const logits = (await ready).runModel(mel);
        port.postMessage({ logits }, [logits.buffer]);
      } catch (err) {
        port.postMessage({ error: String(err) });
      }
    };
  };
})();
