/* Each pair has one offerer, whose ID sorts first: no conflicting offers.
 * Peer messages are serialized to keep early ICE and overlapping RTC operations safe. */
class VoiceChat {
  constructor({send, sendBinary, ui, mediaDevices = navigator.mediaDevices, rtc = globalThis.RTCPeerConnection, getConfig, useWebAudio = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)}) {
    Object.assign(this, {send, ui, mediaDevices, rtc, getConfig, useWebAudio});
    this.id = null; this.localStream = null; this.pendingStream = null; this.active = false;
    this.joining = false; this.generation = 0; this.peers = new Map();
    this.count = 0; this.volume = 1; this.error = ''; this.audioContext = null;
    this.relayConsent=false; this.relayAvailable=null; this.relayWait=new Map(); this.relayError='';
    this.relay=new VoiceRelayAudio({sendBinary,stream:()=>this.localStream,volume:()=>this.volume,
      onChange:()=>this.update(),onError:error=>{this.setRelayConsent(false);this.relayError=error;this.update();}});
  }
  update() {
    this.ui({active: this.active, joining: this.joining, count: this.count,
      connected: [...this.peers.values()].filter(p => p.relayActive || this.connectionStatus(p.pc) === 'connected').length,
      relayCount: this.relay.active.size, relayConsent: this.relayConsent, relayAvailable:this.relayAvailable,
      relayWait:[...new Set(this.relayWait.values())], relayError:this.relayError,
      manualRelay:[...this.peers.values()].some(p=>p.manualRelay), peerCount:this.peers.size,
      failed: [...this.peers.values()].filter(p => !p.relayActive && (this.connectionStatus(p.pc) === 'failed' || (p.timeout && this.connectionStatus(p.pc) !== 'connected'))).length,
      blocked: this.relay.blocked || [...this.peers.values()].some(p => !p.relayActive && (p.blocked || (p.gain && this.audioContext?.state !== 'running'))),
      directFallback: !!this.audioContext && [...this.peers.values()].some(p => !!p.gain),
      interrupted: this.localStream?.getAudioTracks().some(t => t.muted && t.enabled) || false,
      muted: this.localStream ? !this.localStream.getAudioTracks().some(t => t.enabled) : false,
      error: this.error});
  }
  // Apple browsers may suspend media / AudioContext unless it is initiated
  // synchronously in a user gesture. Keep this before any await or network call.
  startAudioContext() {
    if (!this.useWebAudio || this.audioContext) return;
    const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctor) return;
    try {
      const ctx = this.audioContext = new Ctor();
      ctx.onstatechange = () => { if (ctx === this.audioContext) this.update(); };
      ctx.resume().catch(() => this.update());
    } catch { this.audioContext = null; }
  }
  closeAudioContext() {
    const ctx = this.audioContext; this.audioContext = null;
    if (ctx) { ctx.onstatechange = null; ctx.close().catch(()=>{}); }
  }
  async join() {
    if (this.active || this.joining) return;
    if (!globalThis.isSecureContext || !this.rtc || !this.mediaDevices?.getUserMedia) {
      this.error = 'Микрофон недоступен. Открой HTTPS-ссылку в Chrome или Safari (не внутри мессенджера).'; this.update(); return;
    }
    const generation = ++this.generation;
    this.joining = true; this.error = ''; this.update();
    let stream = null;
    try {
      this.startAudioContext();
      if(this.relayConsent&&!this.relay.prepare()){this.relayConsent=false;this.relayError='В браузере нет AudioWorklet для резервного голоса.';}
      // The microphone permission request must be made before fetching ICE
      // settings: otherwise iOS can lose the activation from the tap.
      const mic = this.mediaDevices.getUserMedia({audio: {
        echoCancellation: {ideal:true}, noiseSuppression: {ideal:true}, autoGainControl: {ideal:true}}, video: false});
      const config = Promise.resolve().then(() => this.getConfig()).then(value=>({value}),error=>({error}));
      stream = await mic;
      if (generation !== this.generation) { stream.getTracks().forEach(t => t.stop()); return; }
      this.pendingStream = stream;
      const result = await config;
      if (generation !== this.generation) { stream.getTracks().forEach(t => t.stop()); return; }
      if (result.error) throw result.error;
      if (!stream.getAudioTracks().some(t=>t.readyState==='live')) throw new Error('В потоке нет работающего микрофона.');
      this.ice = result.value;
      this.relayAvailable=!!result.value.wssRelay;
      if(!this.relayAvailable){this.relayConsent=false;this.relay.close();}
      this.pendingStream = null; this.localStream = stream; this.active = true;
      stream.getAudioTracks().forEach(t => {
        t.addEventListener('ended', () => { if (this.localStream === stream) this.leave('Микрофон отключён. Войти заново.'); });
        t.addEventListener('mute', ()=>{this.relay.syncMute();this.update();});
        t.addEventListener('unmute', ()=>{this.relay.syncMute();this.update();});
      });
      if (this.id) this.registerVoice();
    } catch (e) {
      stream?.getTracks().forEach(t=>t.stop());
      if (generation === this.generation) {
        this.pendingStream = null; this.closeAudioContext(); this.relay.close();
        this.error = e.name === 'NotAllowedError' ? 'Доступ к микрофону запрещён. Разреши его в настройках сайта и телефона, затем нажми «Войти».'
          : e.name === 'NotFoundError' ? 'Микрофон не найден. Проверь подключение.'
          : e.name === 'NotReadableError' ? 'Микрофон занят другим приложением или звонком. Освободи его и попробуй снова.'
          : 'Не удалось включить голосовой чат: ' + e.message;
      }
    } finally { if (generation === this.generation) { this.joining = false; this.update(); } }
  }
  leave(error = '') {
    ++this.generation; this.active = false; this.joining = false;
    this.send({type:'vleave'}); for (const id of this.peers.keys()) this.drop(id);
    this.pendingStream?.getTracks().forEach(t => t.stop()); this.pendingStream = null;
    this.localStream?.getTracks().forEach(t => t.stop()); this.localStream = null;
    this.closeAudioContext(); this.relay.close(); this.relayConsent=false; this.relayWait.clear(); this.relayError=''; this.error = error; this.update();
  }
  disconnected() {
    this.id = null; this.count = 0;
    for (const id of this.peers.keys()) this.drop(id);
    this.relayWait.clear(); this.update();
  }
  onMessage(m) {
    if (m.type === 'hello') { this.id = m.id; if (this.active) this.registerVoice(); }
    if (m.type === 'voice') { this.count = m.count; this.update(); }
    if (m.type === 'vdenied') this.leave(m.reason);
    if (m.type === 'vpeers' && this.active && this.id) {
      const wanted = new Set(m.ids);
      for (const id of this.peers.keys()) if (!wanted.has(id)) this.drop(id);
      for (const id of wanted) if (id !== this.id && !this.peers.has(id)) this.make(id);
      this.update();
    }
    if (m.type === 'vrelay-wait' && this.active) {
      if(m.reason&&this.peers.has(m.id))this.relayWait.set(m.id,m.reason);
      else this.relayWait.delete(m.id);
      this.update();
    }
    if (m.type === 'vrelay-state' && this.active) {
      const p=this.peers.get(m.id);if(p)this.switchRelay(p,m.active && this.relayConsent);
    }
    if (m.type === 'vsig' && this.active) {
      const p = this.peers.get(m.from);
      if (p) this.serial(p, () => this.signal(p,m.data));
    }
  }
  registerVoice() {
    this.send({type:'vjoin'});
    if(this.relayAvailable)this.send({type:'vrelay-consent',allowed:this.relayConsent});
  }
  setRelayConsent(allowed) {
    this.relayError='';
    if(allowed&&this.relayAvailable===false){this.relayError='Сервер не поддерживает резервный голос.';allowed=false;}
    if(allowed&&(this.active||this.joining)&&!this.relay.prepare()){
      this.relayError='Этот браузер не поддерживает резервный аудиодвижок.';allowed=false;
    }
    this.relayConsent=allowed;
    if(this.active&&this.id&&this.relayAvailable)this.send({type:'vrelay-consent',allowed});
    if(!allowed){
      for(const p of this.peers.values()){
        p.manualRelay=false;
        if(this.connectionStatus(p.pc)==='connected'&&p.relayReport==='failed')this.reportRelay(p,'connected');
        if(p.relayActive)this.switchRelay(p,false);
      }
      this.relay.close();
    }
    this.update();
  }
  toggleManualRelay() {
    if(!this.active||!this.peers.size||!this.relayAvailable)return;
    const manual=[...this.peers.values()].some(p=>p.manualRelay);
    if(!manual&&!this.relayConsent){
      this.relayError='Сначала явно разреши резервный звук через сервер. Друг тоже должен дать согласие.';
      this.update();return;
    }
    this.relayError='';
    for(const p of this.peers.values()){
      p.manualRelay=!manual;
      if(p.manualRelay)this.reportRelay(p,'failed');
      else if(this.connectionStatus(p.pc)==='connected')this.reportRelay(p,'connected');
    }
    this.update();
  }
  reportRelay(p,state) {
    if(!this.live(p)||!this.relayAvailable||p.relayReport===state)return;
    p.relayReport=state;this.send({type:'vrelay-check',to:p.id,state});
  }
  switchRelay(p,active) {
    if(p.relayActive===active)return;
    p.relayActive=active;
    if(active) {
      this.disconnectRemote(p);p.audio.pause();p.audio.srcObject=null;p.blocked=false;
      this.relay.setPair(p.id,true);
    } else {
      this.relay.setPair(p.id,false);
      if(p.remoteStream)this.attachRemote(p,p.remoteStream);
    }
    this.update();
  }
  onBinary(data) { this.relay.receive(data); }
  connectionStatus(pc) {
    const state = pc.connectionState || pc.iceConnectionState;
    return state === 'completed' ? 'connected' : state;
  }
  live(p) { return this.active && this.peers.get(p.id) === p; }
  serial(p, f) {
    p.chain = p.chain.then(async () => { if (this.live(p)) await f(); }).catch(e => {
      if (this.live(p)) { this.error = 'Ошибка соединения: ' + e.message; this.update(); }
    });
  }
  make(id) {
    const pc = new this.rtc(this.ice), audio = document.createElement('audio');
    audio.autoplay = true; audio.playsInline = true; audio.setAttribute('playsinline',''); audio.volume = this.volume;
    audio.dataset.voicePeer = id; document.body.appendChild(audio);
    const p = {id,pc,audio,chain:Promise.resolve(),queue:[],blocked:false, attempts:0, timer:null,
      offerer: this.id < id, timeout:false, watchdog:null, failureTimer:null, relayActive:false, relayReport:null, manualRelay:false};
    this.peers.set(id,p);
    this.localStream.getAudioTracks().forEach(t => pc.addTrack(t,this.localStream));
    pc.onicecandidate = e => { if (e.candidate && this.live(p)) this.send({type:'vsig',to:id,data:{candidate:e.candidate.toJSON()}}); };
    pc.ontrack = e => { if (this.live(p)) {
      this.attachRemote(p,e.streams[0] || new MediaStream([e.track]));
    }};
    const connectionChanged = () => {
      if (!this.live(p)) return;
      clearTimeout(p.timer); p.timer = null; clearTimeout(p.failureTimer);
      const state = this.connectionStatus(pc);
      if (state === 'connected') {
        p.attempts = 0; p.timeout=false;
        if(p.relayReport==='failed'&&!p.manualRelay)this.reportRelay(p,'connected');
      } else if(state==='failed')this.reportRelay(p,'failed');
      else if(state==='disconnected')p.failureTimer=setTimeout(()=>{
        if(this.live(p)&&this.connectionStatus(pc)==='disconnected'){p.timeout=true;this.reportRelay(p,'failed');this.update();}
      },5000);
      if (p.offerer && ['failed','disconnected'].includes(this.connectionStatus(pc)) && p.attempts < 2)
        p.timer = setTimeout(() => this.serial(p, async () => {
          if (['failed','disconnected'].includes(this.connectionStatus(pc)) && pc.signalingState === 'stable') {
            p.attempts++; await this.offer(p,true);
          }
        }),state === 'failed' ? 1000 : 5000);
      this.update();
    };
    if ('connectionState' in pc) pc.onconnectionstatechange = connectionChanged;
    else pc.oniceconnectionstatechange = connectionChanged;
    p.watchdog = setTimeout(()=>{if(this.live(p) && this.connectionStatus(pc) !== 'connected'){p.timeout=true;this.reportRelay(p,'failed');this.update();}},18000);
    if (p.offerer) this.serial(p,()=>this.offer(p,false));
  }
  async offer(p,restart) {
    const desc = await p.pc.createOffer(restart ? {iceRestart:true} : undefined);
    if (!this.live(p)) return;
    await p.pc.setLocalDescription(desc);
    if (this.live(p)) this.send({type:'vsig',to:p.id,data:{sdp:p.pc.localDescription.toJSON()}});
  }
  async signal(p,d) {
    const pc = p.pc;
    if (d.sdp) {
      if ((d.sdp.type === 'offer' && p.offerer) || (d.sdp.type === 'answer' && !p.offerer)) return;
      await pc.setRemoteDescription(d.sdp);
      for (const c of p.queue.splice(0)) if (this.live(p)) await pc.addIceCandidate(c).catch(()=>{});
      if (d.sdp.type === 'offer' && this.live(p)) {
        await pc.setLocalDescription(await pc.createAnswer());
        if (this.live(p)) this.send({type:'vsig',to:p.id,data:{sdp:pc.localDescription.toJSON()}});
      }
    } else if (d.candidate) {
      if (pc.remoteDescription) await pc.addIceCandidate(d.candidate).catch(()=>{});
      else if (p.queue.length < 100) p.queue.push(d.candidate);
    }
  }
  attachRemote(p, stream) {
    // iOS HTMLMediaElement.volume can be a no-op; route through GainNode.
    // Keep HTML audio as fallback, never play both paths simultaneously.
    this.disconnectRemote(p); p.remoteStream = stream;
    if(p.relayActive)return;
    if (this.audioContext) {
      try {
        p.source = this.audioContext.createMediaStreamSource(stream);
        p.gain = this.audioContext.createGain();
        p.gain.gain.value = this.volume;
        p.source.connect(p.gain); p.gain.connect(this.audioContext.destination);
        p.audio.pause(); p.audio.srcObject = null; p.blocked = false;
        this.update(); return;
      } catch { this.disconnectRemote(p); }
    }
    p.audio.srcObject = stream; this.play(p);
  }
  disconnectRemote(p) {
    if (p.source) { try { p.source.disconnect(); } catch {} p.source = null; }
    if (p.gain) { try { p.gain.disconnect(); } catch {} p.gain = null; }
  }
  drop(id) {
    const p = this.peers.get(id); if (!p) return;
    this.peers.delete(id); clearTimeout(p.timer); clearTimeout(p.watchdog); clearTimeout(p.failureTimer); this.relay.setPair(id,false); this.relayWait.delete(id); this.disconnectRemote(p);
    p.pc.close(); p.audio.pause(); p.audio.srcObject = null; p.audio.remove();
  }
  play(p) {
    if (p.relayActive || p.gain || !p.audio.srcObject) return;
    p.audio.play().then(()=>{ if(this.live(p)){ p.blocked=false; this.update(); } })
      .catch(()=>{ if(this.live(p)){ p.blocked=true; this.update(); } });
  }
  unlock() {
    this.relay.unlock();
    const ctx = this.audioContext;
    if (ctx && ctx.state !== 'running') ctx.resume().then(()=>this.update()).catch(()=>this.update());
    for (const p of this.peers.values()) this.play(p);
    this.update();
  }
  directAudio() {
    // A user-triggered fallback for iOS devices where WebAudio remains
    // interrupted. HTML playback is invoked during this tap.
    const streams = [...this.peers.values()].filter(p=>p.remoteStream&&!p.relayActive);
    for(const p of streams) this.disconnectRemote(p);
    this.closeAudioContext();
    for(const p of streams) { p.audio.srcObject=p.remoteStream; p.blocked=false; this.play(p); }
    this.update();
  }
  foreground() { if(this.active) this.update(); }
  mute() { if (this.localStream) for (const t of this.localStream.getAudioTracks()) t.enabled=!t.enabled; this.relay.syncMute(); this.update(); }
  setVolume(v) {
    this.volume = Math.max(0,Math.min(1,v));this.relay.setVolume(this.volume);
    for (const p of this.peers.values()) {
      p.audio.volume=this.volume;
      if (p.gain) p.gain.gain.value=this.volume;
    }
  }
}
