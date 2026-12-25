/* Each pair has one offerer, whose ID sorts first: no conflicting offers.
 * Peer messages are serialized to keep early ICE and overlapping RTC operations safe. */
class VoiceChat {
  constructor({send, ui, mediaDevices = navigator.mediaDevices, rtc = globalThis.RTCPeerConnection, getConfig}) {
    Object.assign(this, {send, ui, mediaDevices, rtc, getConfig});
    this.id = null; this.localStream = null; this.active = false;
    this.joining = false; this.generation = 0; this.peers = new Map();
    this.count = 0; this.volume = 1; this.error = '';
  }
  update() {
    this.ui({active: this.active, joining: this.joining, count: this.count,
      connected: [...this.peers.values()].filter(p => p.pc.connectionState === 'connected').length,
      failed: [...this.peers.values()].filter(p => p.pc.connectionState === 'failed').length,
      blocked: [...this.peers.values()].some(p => p.blocked),
      muted: this.localStream ? !this.localStream.getAudioTracks().some(t => t.enabled) : false,
      error: this.error});
  }
  async join() {
    if (this.active || this.joining) return;
    if (!this.rtc || !this.mediaDevices?.getUserMedia) {
      this.error = 'Микрофон недоступен: нужен HTTPS и поддержка WebRTC.'; this.update(); return;
    }
    const generation = ++this.generation;
    this.joining = true; this.error = ''; this.update();
    try {
      const config = await this.getConfig();
      const stream = await this.mediaDevices.getUserMedia({audio: {
        echoCancellation: true, noiseSuppression: true, autoGainControl: true}, video: false});
      if (generation !== this.generation) { stream.getTracks().forEach(t => t.stop()); return; }
      this.ice = config; this.localStream = stream; this.active = true;
      stream.getAudioTracks().forEach(t => t.addEventListener('ended', () => {
        if (this.localStream === stream) this.leave('Микрофон отключён. Войти заново.');
      }));
      if (this.id) this.send({type:'vjoin'});
    } catch (e) {
      if (generation === this.generation) this.error = e.name === 'NotAllowedError' ?
        'Доступ к микрофону запрещён. Разреши его в браузере.' : 'Не удалось включить голосовой чат: ' + e.message;
    } finally { if (generation === this.generation) { this.joining = false; this.update(); } }
  }
  leave(error = '') {
    ++this.generation; this.active = false; this.joining = false;
    this.send({type:'vleave'}); for (const id of this.peers.keys()) this.drop(id);
    this.localStream?.getTracks().forEach(t => t.stop()); this.localStream = null;
    this.error = error; this.update();
  }
  disconnected() {
    this.id = null; this.count = 0;
    for (const id of this.peers.keys()) this.drop(id);
    this.update();
  }
  onMessage(m) {
    if (m.type === 'hello') { this.id = m.id; if (this.active) this.send({type:'vjoin'}); }
    if (m.type === 'voice') { this.count = m.count; this.update(); }
    if (m.type === 'vdenied') this.leave(m.reason);
    if (m.type === 'vpeers' && this.active && this.id) {
      const wanted = new Set(m.ids);
      for (const id of this.peers.keys()) if (!wanted.has(id)) this.drop(id);
      for (const id of wanted) if (id !== this.id && !this.peers.has(id)) this.make(id);
      this.update();
    }
    if (m.type === 'vsig' && this.active) {
      const p = this.peers.get(m.from);
      if (p) this.serial(p, () => this.signal(p,m.data));
    }
  }
  live(p) { return this.active && this.peers.get(p.id) === p; }
  serial(p, f) {
    p.chain = p.chain.then(async () => { if (this.live(p)) await f(); }).catch(e => {
      if (this.live(p)) { this.error = 'Ошибка соединения: ' + e.message; this.update(); }
    });
  }
  make(id) {
    const pc = new this.rtc(this.ice), audio = document.createElement('audio');
    audio.autoplay = true; audio.playsInline = true; audio.volume = this.volume;
    audio.dataset.voicePeer = id; document.body.appendChild(audio);
    const p = {id,pc,audio,chain:Promise.resolve(),queue:[],blocked:false, attempts:0, timer:null,
      offerer: this.id < id};
    this.peers.set(id,p);
    this.localStream.getAudioTracks().forEach(t => pc.addTrack(t,this.localStream));
    pc.onicecandidate = e => { if (e.candidate && this.live(p)) this.send({type:'vsig',to:id,data:{candidate:e.candidate.toJSON()}}); };
    pc.ontrack = e => { if (this.live(p)) {
      audio.srcObject = e.streams[0] || new MediaStream([e.track]); this.play(p);
    }};
    pc.onconnectionstatechange = () => {
      if (!this.live(p)) return;
      clearTimeout(p.timer); p.timer = null;
      if (pc.connectionState === 'connected') p.attempts = 0;
      if (p.offerer && ['failed','disconnected'].includes(pc.connectionState) && p.attempts < 2)
        p.timer = setTimeout(() => this.serial(p, async () => {
          if (['failed','disconnected'].includes(pc.connectionState) && pc.signalingState === 'stable') {
            p.attempts++; await this.offer(p,true);
          }
        }),pc.connectionState === 'failed' ? 1000 : 5000);
      this.update();
    };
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
  drop(id) {
    const p = this.peers.get(id); if (!p) return;
    this.peers.delete(id); clearTimeout(p.timer);
    p.pc.close(); p.audio.srcObject = null; p.audio.remove();
  }
  play(p) {
    p.audio.play().then(()=>{ if(this.live(p)){ p.blocked=false; this.update(); } })
      .catch(()=>{ if(this.live(p)){ p.blocked=true; this.update(); } });
  }
  unlock() { for (const p of this.peers.values()) this.play(p); }
  mute() { if (this.localStream) for (const t of this.localStream.getAudioTracks()) t.enabled=!t.enabled; this.update(); }
  setVolume(v) { this.volume = Math.max(0,Math.min(1,v)); for (const p of this.peers.values()) p.audio.volume=this.volume; }
}
