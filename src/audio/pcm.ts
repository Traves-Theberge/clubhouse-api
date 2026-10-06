export const SAMPLE_RATE = 16000;
export const MAX_RECEIVE_SAMPLES = SAMPLE_RATE * 5;

// Fixed ring; overwritten samples are counted so consumers can detect lost audio.
export class PcmRing {
  samples: Int16Array;
  start: number;
  size: number;
  droppedSamples: number;
  constructor() { this.samples = new Int16Array(MAX_RECEIVE_SAMPLES); this.start = 0; this.size = 0; this.droppedSamples = 0; }
  push(samples: Int16Array) {
    for (const sample of samples) {
      const at = (this.start + this.size) % this.samples.length;
      this.samples[at] = sample;
      if (this.size === this.samples.length) { this.start = (this.start + 1) % this.samples.length; this.droppedSamples++; }
      else this.size++;
    }
  }
  read(count: number) {
    const result = new Int16Array(Math.min(count, this.size));
    for (let i = 0; i < result.length; i++) result[i] = this.samples[(this.start + i) % this.samples.length];
    this.start = (this.start + result.length) % this.samples.length;
    this.size -= result.length;
    return result;
  }
  takeDroppedSamples() { const count = this.droppedSamples; this.droppedSamples = 0; return count; }
  clear() { this.samples.fill(0); this.start = 0; this.size = 0; this.droppedSamples = 0; }
}

// Area-weighted streaming downsampling; fractional bin state survives render blocks.
export class PcmResampler {
  width: number;
  remaining: number;
  sum: number;
  constructor(rate: number) {
    if (!Number.isFinite(rate) || rate < SAMPLE_RATE) throw new Error('Unsupported receive sample rate.');
    this.width = rate / SAMPLE_RATE;
    this.remaining = this.width;
    this.sum = 0;
  }
  process(channels: Float32Array[]) {
    if (!channels.length) return new Int16Array();
    const result: number[] = [];
    for (let i = 0; i < channels[0].length; i++) {
      let value = 0;
      for (const channel of channels) value += channel[i] / channels.length;
      let weight = 1;
      while (weight > 1e-9) {
        const part = Math.min(weight, this.remaining);
        this.sum += value * part;
        this.remaining -= part;
        weight -= part;
        if (this.remaining < 1e-9) {
          const sample = Math.max(-1, Math.min(1, this.sum / this.width));
          result.push(Math.round(sample * (sample < 0 ? 32768 : 32767)));
          this.remaining = this.width;
          this.sum = 0;
        }
      }
    }
    return Int16Array.from(result);
  }
  reset() { this.remaining = this.width; this.sum = 0; }
}
