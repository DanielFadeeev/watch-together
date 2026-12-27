/* G.711 μ-law, 8kHz mono. Voice activity gating avoids streaming silence.
 * Shared by browser playback, the AudioWorklet, and node tests. */
(function(root){
  function encode(x) {
    let v=Math.max(-32768,Math.min(32767,Math.round(x*32767)));
    const sign=v<0?0x80:0;v=Math.min(32635,Math.abs(v))+132;
    let exponent=7;
    for(let mask=0x4000;exponent>0&&!(v&mask);mask>>=1) exponent--;
    return (~(sign|(exponent<<4)|((v>>(exponent+3))&15)))&255;
  }
  function decode(u) {
    u=(~u)&255;
    let v=(((u&15)<<3)+132)<<((u>>4)&7);v-=132;
    return ((u&128)?-v:v)/32768;
  }
  class FrameEncoder {
    constructor(rate,send) {
      this.rate=rate;this.send=send;this.phase=0;this.sum=0;this.n=0;
      this.frame=new Float32Array(320);this.pos=0;this.seq=0;
      this.noise=.003;this.hang=0;this.pre=[];this.enabled=true;
    }
    setEnabled(enabled) {
      this.enabled=enabled;this.hang=0;this.pre=[];this.pos=0;this.phase=0;this.sum=0;this.n=0;
    }
    push(samples) {
      if(!this.enabled) return;
      for(const sample of samples) {
        this.sum+=sample;this.n++;this.phase+=8000;
        if(this.phase>=this.rate) {
          this.phase-=this.rate;this.frame[this.pos++]=this.sum/this.n;this.sum=0;this.n=0;
          if(this.pos===320){this.emit();this.pos=0;}
        }
      }
    }
    emit() {
      let energy=0;
      for(const x of this.frame) energy+=x*x;
      const rms=Math.sqrt(energy/320);
      const spoken=rms>=Math.max(.009,Math.min(.035,this.noise*2.7));
      const was=this.hang>0;
      if(spoken) this.hang=4;
      else {this.hang=Math.max(0,this.hang-1);if(!was)this.noise=.98*this.noise+.02*Math.min(rms,.013);}
      const packet=new Uint8Array(325);packet[0]=0xa1;
      new DataView(packet.buffer).setUint32(1,this.seq++>>>0);
      for(let i=0;i<320;i++)packet[5+i]=encode(this.frame[i]);
      if(spoken||was) {
        if(!was) for(const prev of this.pre)this.send(prev);
        this.pre=[];this.send(packet);
      } else {
        this.pre.push(packet);if(this.pre.length>2)this.pre.shift();
      }
    }
  }
  const api={encode,decode,FrameEncoder};
  root.VoiceRelayCodec=api;
  if(typeof module!=='undefined')module.exports=api;
})(globalThis);
