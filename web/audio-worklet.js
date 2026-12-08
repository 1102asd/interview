class InterviewPcm extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.realtime = options.processorOptions?.realtime === true;
    this.segmentLength = Math.round(sampleRate * (this.realtime ? 0.1 : 3));
    this.frames = new Int16Array(this.segmentLength);
    this.offset = 0;
    this.energy = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel) {
      for (const sample of channel) {
        const clipped = Math.max(-1, Math.min(1, sample));
        this.energy += clipped * clipped;
        this.frames[this.offset++] = clipped * (clipped < 0 ? 32768 : 32767);
        if (this.offset === this.frames.length) {
          if (this.realtime || this.energy / this.segmentLength > 0.000025) {
            this.port.postMessage(this.frames.buffer, [this.frames.buffer]);
            this.frames = new Int16Array(this.segmentLength);
          }
          this.offset = 0;
          this.energy = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("interview-pcm", InterviewPcm);
