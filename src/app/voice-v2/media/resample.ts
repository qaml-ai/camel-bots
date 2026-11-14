// Lifted from qaml-ai/run aa274ab8 src/voice/turns/features.ts (2026-11-14); only imports changed.
/** Half-band low-pass taps for 2:3 resampling (24 kHz to 16 kHz): a windowed sinc at 7.2 kHz, of 48 kHz (the 2x upsampled rate). */
const RESAMPLE_TAPS = (() => {
  const taps = 48, cutoff = 7_200 / 48_000;
  const out = new Float64Array(taps);
  let sum = 0;
  for (let n = 0; n < taps; n++) {
    const t = n - (taps - 1) / 2;
    const sinc = t === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * t) / (Math.PI * t);
    const w = 0.42 - 0.5 * Math.cos(2 * Math.PI * n / (taps - 1)) + 0.08 * Math.cos(4 * Math.PI * n / (taps - 1));
    out[n] = sinc * w;
    sum += out[n];
  }
  for (let n = 0; n < taps; n++) out[n] *= 2 / sum;
  return out;
})();

/**
 * A stream of 24 kHz mono PCM as 16 kHz (2:3, low-passed so nothing above 8 kHz folds back), keeping the filter's history
 * between chunks, so 20 ms frames in give 20 ms frames out (480 samples to 320).
 */
export class Resampler24To16 {
  /** The last input samples the filter still reaches (HISTORY), then each chunk. */
  private buffer = new Float64Array(HISTORY);
  /** Input samples taken, and output samples made, since the start. */
  private taken = 0;
  private made = 0;

  push(pcm: Int16Array): Int16Array {
    const buffer = new Float64Array(HISTORY + pcm.length);
    buffer.set(this.buffer.subarray(this.buffer.length - HISTORY));
    buffer.set(pcm, HISTORY);
    // Input sample i (global) is at buffer[i - (taken - HISTORY)]; upsampled, it is at 2i. Output m is at 3m.
    const base = this.taken - HISTORY;
    const total = this.taken + pcm.length;
    const out: number[] = [];
    // Output m needs input up to floor(3m / 2).
    for (let m = this.made; Math.floor(3 * m / 2) < total; m++) {
      const u = 3 * m;
      let acc = 0;
      for (let i = Math.floor(u / 2); 2 * i > u - RESAMPLE_TAPS.length && i >= base; i--) acc += RESAMPLE_TAPS[u - 2 * i] * buffer[i - base];
      out.push(Math.max(-32_768, Math.min(32_767, Math.round(acc))));
      this.made = m + 1;
    }
    this.taken = total;
    this.buffer = buffer;
    return Int16Array.from(out);
  }
}
const HISTORY = RESAMPLE_TAPS.length / 2;
