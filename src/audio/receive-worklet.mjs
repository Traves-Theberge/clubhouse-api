import { PcmResampler } from './pcm.mjs';

class ReceiveProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.resampler = new PcmResampler(sampleRate);
    this.active = false;
    this.port.onmessage = ({ data }) => {
      this.active = data === true;
      if (!this.active) this.resampler.reset();
    };
  }
  process(inputs) {
    if (this.active && inputs[0]?.length) {
      const pcm = this.resampler.process(inputs[0]);
      if (pcm.length) this.port.postMessage(pcm, [pcm.buffer]);
    }
    return true;
  }
}
registerProcessor('clubhouse-receive', ReceiveProcessor);
