import './voice-relay-codec.js?v=relay2';
class RelayCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.encoder=new globalThis.VoiceRelayCodec.FrameEncoder(sampleRate,packet=>{
      this.port.postMessage(packet.buffer,[packet.buffer]);
    });
    this.port.onmessage=e=>this.encoder.setEnabled(!!e.data.enabled);
  }
  process(inputs) {
    const input=inputs[0]?.[0];
    if(input)this.encoder.push(input);
    return true;
  }
}
registerProcessor('relay-capture',RelayCapture);
