// Toca na transmissão o som capturado só do programa transmitido (app do Windows, veja desktop/main.js).
// Recebe PCM 16 bits estéreo 48 kHz em pedaços e entrega no ritmo do áudio, com uma pequena reserva
// contra os solavancos da entrega. O relógio da placa e o do navegador andam um pouco diferentes:
// se a reserva crescer demais, descarta o excesso para o atraso não ir aumentando.
const CAPACITY = 48000; // 1 s
const START = 1920; // 40 ms guardados antes de começar a tocar
const MAX = 9600; // acima de 200 ms, volta para a reserva inicial

class AppAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.left = new Float32Array(CAPACITY);
    this.right = new Float32Array(CAPACITY);
    this.read = 0;
    this.size = 0;
    this.playing = false;
    this.port.onmessage = ({ data }) => this.push(new Int16Array(data));
  }

  push(pcm) {
    const frames = pcm.length >> 1;
    for (let i = 0; i < frames; i++) {
      const at = (this.read + this.size) % CAPACITY;
      this.left[at] = pcm[2 * i] / 32768;
      this.right[at] = pcm[2 * i + 1] / 32768;
      if (this.size < CAPACITY) this.size++;
      else this.read = (this.read + 1) % CAPACITY;
    }
    if (this.size > MAX) {
      this.read = (this.read + this.size - START) % CAPACITY;
      this.size = START;
    }
  }

  process(_inputs, outputs) {
    const [out] = outputs;
    const frames = out[0].length;
    if (!this.playing && this.size >= START) this.playing = true;
    if (!this.playing) return true;
    for (let i = 0; i < frames; i++) {
      if (!this.size) {
        // faltou áudio: silêncio até juntar a reserva de novo
        this.playing = false;
        break;
      }
      out[0][i] = this.left[this.read];
      if (out[1]) out[1][i] = this.right[this.read];
      this.read = (this.read + 1) % CAPACITY;
      this.size--;
    }
    return true;
  }
}

registerProcessor('app-audio', AppAudioProcessor);
