import { PcmPlayout } from './pcm.js';

class PublishProcessor extends AudioWorkletProcessor {
  playout: PcmPlayout;
  constructor() {
    super();
    this.playout = new PcmPlayout(sampleRate);
    this.port.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (data instanceof Int16Array) this.playout.push(data);
      else if (typeof data === 'number' && Number.isFinite(data) && data > 0) this.playout.arm(data);
    };
  }
  process(_inputs: Float32Array[][], outputs: Float32Array[][]) {
    const output = outputs[0]?.[0];
    if (!output) return true;
    const { played, idle } = this.playout.render(output);
    if (played !== null) this.port.postMessage(played);
    if (idle) this.port.postMessage('idle');
    return true;
  }
}
registerProcessor('clubhouse-publish', PublishProcessor);
