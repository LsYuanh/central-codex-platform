// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Loaded as a same-origin AudioWorklet. Its output channels stay silent.
class VoiceProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Float32Array(1600);
    this.length = 0;
    this.stopped = false;
    this.port.onmessage = event => {
      if (event.data !== "stop" || this.stopped) return;
      this.stopped = true;
      this.flush();
      this.port.postMessage("stopped");
    };
  }
  flush() {
    if (!this.length) return;
    const samples = this.samples.slice(0, this.length);
    this.samples.fill(0);
    this.length = 0;
    this.port.postMessage(samples, [samples.buffer]);
  }
  process(inputs) {
    if (this.stopped) return false;
    const channel = inputs[0]?.[0];
    if (channel) for (const sample of channel) {
      this.samples[this.length++] = sample;
      if (this.length === this.samples.length) this.flush();
    }
    return true;
  }
}
registerProcessor("yuanzhou-voice", VoiceProcessor);
