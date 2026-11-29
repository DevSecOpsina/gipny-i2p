/** Mandatory live voice disguise for I2P calls. It runs on outgoing PCM only,
 * before encryption, so no peer needs a decoder and the setting cannot be
 * turned off: every call carries an altered voice.
 *
 * A two-tap granular pitch shifter (crossfaded delay reads) changes the
 * speaker's pitch, a low ring modulation adds a robotic timbre and soft
 * clipping adds harmonics. All state lives with one call; a new call starts
 * from a clean buffer. */
const BUFFER = 4096;
const CROSSFADE = 512;
const PITCH_STEP = 0.78;
const RING_HZ = 37;
const RING_RATE = 8000;

export class VoiceDisguise {
  private readonly buffer = new Float32Array(BUFFER);
  private write = 0;
  private readA = BUFFER - CROSSFADE - 88;
  private readB = BUFFER - 88;
  private fade = 0;
  private sample = 0;

  private wrap(value: number): number {
    let index = value;
    while (index < 0) index += BUFFER;
    while (index >= BUFFER) index -= BUFFER;
    return index;
  }

  process(block: Int16Array): Int16Array {
    const out = new Int16Array(block.length);
    for (let i = 0; i < block.length; i++) {
      this.buffer[this.write] = block[i]! / 32768;
      this.write = (this.write + 1) % BUFFER;

      const a = this.buffer[this.readA | 0]!;
      const b = this.buffer[this.readB | 0]!;
      let value = a * (1 - this.fade) + b * this.fade;
      value *= 0.72 + 0.28 * Math.sin(2 * Math.PI * RING_HZ * (this.sample + i) / RING_RATE);
      value = Math.tanh(value * 1.7);
      out[i] = Math.round(Math.max(-1, Math.min(1, value)) * 32767);

      this.readA = this.wrap(this.readA + PITCH_STEP);
      this.readB = this.wrap(this.readB + PITCH_STEP);
      this.fade += 1 / CROSSFADE;
      if (this.fade >= 1) {
        this.fade = 0;
        this.readA = this.wrap(this.readB - CROSSFADE);
      }
    }
    this.sample += block.length;
    return out;
  }
}
