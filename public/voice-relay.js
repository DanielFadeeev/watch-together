/* Fallback transport only: one small voice packet per active-speech frame.
 * No recording and no local storage. The existing microphone is reused. */
class VoiceRelayAudio {
  constructor({sendBinary,stream,volume,onChange,onError}) {
    Object.assign(this,{sendBinary,stream,volume,onChange,onError});
    this.ctx=null;this.active=new Set();this.players=new Map();this.generation=0;this.capture=null;
    this.module=null;this.starting=false;this.framesSent=0;this.framesPlayed=0;
  }
  prepare() {
    if(this.ctx) return true;
    const Ctor=globalThis.AudioContext||globalThis.webkitAudioContext;
    if(!Ctor||!globalThis.isSecureContext) return false;
    try {
      const ctx=new Ctor();
      if(!ctx.audioWorklet||!globalThis.AudioWorkletNode){ctx.close().catch(()=>{});return false;}
      this.ctx=ctx;ctx.onstatechange=()=>{if(this.ctx===ctx)this.onChange();};
      ctx.resume().catch(()=>this.onChange());return true;
    } catch {return false;}
  }
  unlock() { this.ctx?.resume().catch(()=>this.onChange()); }
  get blocked() { return this.active.size>0&&this.ctx?.state!=='running'; }
  setPair(id,enabled) {
    if(enabled) this.active.add(id);
    else {this.active.delete(id);this.stopPlayer(id);}
    if(this.active.size) this.startCapture();else this.stopCapture();
    this.onChange();
  }
  async loadWorklet(ctx) {
    // ngrok free interstitial can replace a worklet's module GET with HTML.
    // AudioWorklet.addModule cannot set request headers. Fetch our two known
    // same-origin JS files first, using ngrok's documented API header, then
    // load a self-contained Blob. No remote or user-provided script is loaded.
    const options={cache:'no-store',headers:{'ngrok-skip-browser-warning':'true'}};
    async function script(path) {
      const response=await fetch(path,options);
      if(!response.ok||!/(javascript|ecmascript)/i.test(response.headers.get('content-type')||'')) {
        throw new Error('Резервный аудиодвижок не загрузился. Перезагрузи комнату и проверь HTTPS-связь.');
      }
      return response.text();
    }
    const [codec,worklet]=await Promise.all([
      script('/voice-relay-codec.js?v=relay2'),script('/voice-relay-worklet.js?v=relay2')
    ]);
    const importLine="import './voice-relay-codec.js?v=relay2';";
    if(!worklet.includes(importLine))throw new Error('Версии аудиодвижка не совпадают. Обнови страницу.');
    const blob=new Blob([codec,'\n',worklet.replace(importLine,'')],{type:'text/javascript'});
    const url=URL.createObjectURL(blob);
    try { await ctx.audioWorklet.addModule(url); }
    finally { URL.revokeObjectURL(url); }
  }
  async startCapture() {
    if(this.capture||this.starting||!this.active.size||!this.ctx) return;
    const ctx=this.ctx,generation=this.generation,stream=this.stream();
    if(!stream) return;
    this.starting=true;
    try {
      this.module ||= this.loadWorklet(ctx);
      await this.module;
      if(this.generation!==generation||this.ctx!==ctx||!this.active.size)return;
      const source=ctx.createMediaStreamSource(stream),gain=ctx.createGain();
      const node=new AudioWorkletNode(ctx,'relay-capture',{numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[1]});
      gain.gain.value=0;source.connect(node);node.connect(gain);gain.connect(ctx.destination);
      this.capture={source,node,gain};
      node.port.onmessage=e=>{
        if(this.ctx!==ctx||!this.active.size||!this.stream()?.getAudioTracks().some(t=>t.enabled&&!t.muted&&t.readyState==='live'))return;
        if(e.data instanceof ArrayBuffer&&e.data.byteLength===325&&this.sendBinary(e.data)) this.framesSent++;
      };
      this.syncMute();
    } catch(e) {
      if(this.generation===generation){this.module=null;this.onError('Резервный аудиодвижок недоступен: '+e.message);}
    } finally {if(this.generation===generation)this.starting=false;}
  }
  syncMute() {
    this.capture?.node.port.postMessage({enabled:!!this.stream()?.getAudioTracks().some(t=>t.enabled&&!t.muted&&t.readyState==='live')});
  }
  stopCapture() {
    ++this.generation;this.starting=false;
    const c=this.capture;this.capture=null;
    if(c){c.node.port.onmessage=null;c.node.port.close();c.source.disconnect();c.node.disconnect();c.gain.disconnect();}
  }
  stopPlayer(id) {
    const p=this.players.get(id);if(!p)return;
    for(const node of p.nodes){try{node.stop();}catch{}node.disconnect();}
    p.gain.disconnect();this.players.delete(id);
  }
  receive(buffer) {
    if(!(buffer instanceof ArrayBuffer)||buffer.byteLength<327||!this.ctx||this.ctx.state!=='running')return;
    const data=new Uint8Array(buffer),len=data[1];
    if(data[0]!==0xa2||!len||buffer.byteLength!==326+len)return;
    const id=String.fromCharCode(...data.slice(2,2+len));
    if(!this.active.has(id))return;
    const seq=new DataView(buffer).getUint32(2+len),ctx=this.ctx;
    let p=this.players.get(id);
    if(!p) {
      const gain=ctx.createGain();gain.gain.value=this.volume();gain.connect(ctx.destination);
      p={gain,next:0,last:null,nodes:new Set()};this.players.set(id,p);
    }
    if(p.last!==null&&((seq-p.last)>>>0)>=0x80000000)return;
    if(p.last===seq)return;
    p.last=seq;
    // WSS is ordered, but mobile reconnects can deliver a burst. Bound latency
    // and discard excessive late frames rather than accumulating a long queue.
    if(p.next>ctx.currentTime+.30||p.nodes.size>=8)return;
    const audio=ctx.createBuffer(1,320,8000),samples=audio.getChannelData(0);
    for(let i=0;i<320;i++)samples[i]=VoiceRelayCodec.decode(data[6+len+i]);
    const node=ctx.createBufferSource();node.buffer=audio;node.connect(p.gain);p.nodes.add(node);
    const at=Math.max(p.next,ctx.currentTime+.055);
    node.onended=()=>{p.nodes.delete(node);node.disconnect();};
    node.start(at);p.next=at+.04;this.framesPlayed++;
  }
  setVolume(v){for(const p of this.players.values())p.gain.gain.value=v;}
  close() {
    this.active.clear();this.stopCapture();
    for(const id of this.players.keys())this.stopPlayer(id);
    const ctx=this.ctx;this.ctx=null;this.module=null;
    if(ctx){ctx.onstatechange=null;ctx.close().catch(()=>{});}
  }
}
