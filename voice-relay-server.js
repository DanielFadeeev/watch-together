'use strict';
// No recording, persistence or media processing. Audio is forwarded in memory
// only to other consenting voice participants of the same room.
const FRAME_BYTES = 325; // type(1), sequence(4), G.711 μ-law 320 samples @8kHz
const MAX_BUFFER = 32 * 1024;
const MAX_PAIRS = 6;
class VoiceRelayServer {
  constructor(rooms, {enabled=true, budgetBytes=500*1024*1024}={}) {
    this.rooms=rooms; this.enabled=enabled; this.budgetBytes=budgetBytes;
    this.bytes=0; this.exhausted=false;
  }
  init(ws) {
    ws.relayAllowed=false; ws.relayFailures=new Set(); ws.relayActive=new Set(); ws.relayWaiting=new Map();
    ws.relayTokens=8; ws.relayAt=Date.now();
  }
  send(ws,o) {
    if(ws.readyState===1) ws.send(JSON.stringify(o));
  }
  waiting(a,b,reason) {
    if((a.relayWaiting.get(b.id)||'')===reason) return;
    if(reason) a.relayWaiting.set(b.id,reason); else a.relayWaiting.delete(b.id);
    this.send(a,{type:'vrelay-wait',id:b.id,reason:reason || ''});
  }
  setPair(a,b,active) {
    if(a.relayActive.has(b.id)===active && b.relayActive.has(a.id)===active) return;
    for(const [x,y] of [[a,b],[b,a]]) {
      if(active) x.relayActive.add(y.id); else x.relayActive.delete(y.id);
      this.send(x,{type:'vrelay-state',id:y.id,active});
    }
  }
  refresh(room) {
    const clients=[...room.clients].filter(c=>c.voice);
    // Tear down pairs before allocating capacity; never revive a departed peer.
    for(let i=0;i<clients.length;i++) for(let j=i+1;j<clients.length;j++) {
      const a=clients[i],b=clients[j];
      const need=a.relayFailures.has(b.id)||b.relayFailures.has(a.id);
      const eligible=this.enabled&&!this.exhausted&&a.voice&&b.voice&&a.relayAllowed&&b.relayAllowed&&need;
      if(!eligible) this.setPair(a,b,false);
    }
    let count=clients.reduce((n,c)=>n+c.relayActive.size,0)/2;
    for(let i=0;i<clients.length;i++) for(let j=i+1;j<clients.length;j++) {
      const a=clients[i],b=clients[j];
      const need=a.relayFailures.has(b.id)||b.relayFailures.has(a.id);
      let reason='';
      if(need&&a.voice&&b.voice) {
        if(!this.enabled) reason='disabled';
        else if(this.exhausted) reason='budget';
        else if(!a.relayAllowed||!b.relayAllowed) reason='consent';
        else if(!a.relayActive.has(b.id)) {
          if(count>=MAX_PAIRS) reason='capacity';
          else {this.setPair(a,b,true);count++;}
        }
      }
      this.waiting(a,b,reason); this.waiting(b,a,reason);
    }
  }
  control(ws,room,msg) {
    if(msg.type!=='vrelay-consent'&&msg.type!=='vrelay-check') return false;
    if(!ws.voice) return true;
    if(msg.type==='vrelay-consent') {
      if(typeof msg.allowed!=='boolean') return true;
      ws.relayAllowed=msg.allowed;
    } else {
      const other=[...room.clients].find(c=>c.id===msg.to&&c.voice&&c!==ws);
      if(!other||!['failed','connected'].includes(msg.state)) return true;
      if(msg.state==='failed') ws.relayFailures.add(other.id);
      else ws.relayFailures.delete(other.id);
    }
    this.refresh(room);return true;
  }
  leave(ws,room) {
    ws.relayAllowed=false;ws.relayFailures.clear();
    for(const peer of room.clients) {
      if(peer===ws) continue;
      this.setPair(ws,peer,false);
      peer.relayFailures.delete(ws.id);
      this.waiting(peer,ws,'');
    }
    ws.relayActive.clear();ws.relayWaiting.clear();
    this.refresh(room);
  }
  frame(ws,room,raw) {
    if(!this.enabled||this.exhausted||!ws.voice||!ws.relayAllowed||!ws.relayActive.size||
       raw.length!==FRAME_BYTES||raw[0]!==0xa1) return;
    const now=Date.now();
    ws.relayTokens=Math.min(8,ws.relayTokens+Math.max(0,now-ws.relayAt)*.032);
    ws.relayAt=now;
    if(ws.relayTokens<1) return;
    ws.relayTokens-=1;
    const peers=[...room.clients].filter(c=>c!==ws&&c.voice&&c.relayAllowed&&
      c.readyState===1&&c.bufferedAmount<MAX_BUFFER&&ws.relayActive.has(c.id)&&c.relayActive.has(ws.id));
    if(!peers.length) return;
    const id=Buffer.from(ws.id,'ascii');
    const packet=Buffer.concat([Buffer.from([0xa2,id.length]),id,raw.subarray(1)]);
    const cost=raw.length+packet.length*peers.length;
    if(this.bytes+cost>this.budgetBytes) {
      this.exhausted=true;
      for(const r of this.rooms.values()) this.refresh(r);
      return;
    }
    this.bytes+=cost;
    for(const c of peers) c.send(packet,{binary:true});
  }
}
module.exports={VoiceRelayServer,FRAME_BYTES};
