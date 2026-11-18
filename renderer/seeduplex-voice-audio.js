// Capture mono audio in 20 ms 16 kHz PCM16 frames (640 bytes/packet); device rate may be 44.1/48 kHz.
class BotStudioVoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(320);
    this.index = 0;
    this.phase = 0;
    this.sum = 0;
    this.count = 0;
  }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (input) {
      for (const value of input) {
        this.sum += value;
        this.count++;
        this.phase += 16000;
        if (this.phase >= sampleRate) {
          this.phase -= sampleRate;
          const x = Math.max(-1, Math.min(1, this.sum / this.count));
          this.frame[this.index++] = Math.round(x * (x < 0 ? 32768 : 32767));
          this.sum = 0;
          this.count = 0;
          if (this.index === 320) {
            this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
            this.frame = new Int16Array(320);
            this.index = 0;
          }
        }
      }
    }
    return true;
  }
}
registerProcessor('botstudio-voice-capture', BotStudioVoiceCapture);
