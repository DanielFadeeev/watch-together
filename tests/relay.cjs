const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const net=require('node:net');
const {once}=require('node:events');
const WebSocket=require('ws');
const {encode,decode,FrameEncoder}=require('../public/voice-relay-codec.js');
const {VoiceRelayServer}=require('../voice-relay-server.js');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
test('G.711 round trip, 8 kHz 40 ms frames, VAD and mute',()=>{
  for(const sample of [-.9,-.3,-.05,0,.05,.3,.9])assert(Math.abs(decode(encode(sample))-sample)<.035);
  for(const rate of [44100,48000]){
    const packets=[],enc=new FrameEncoder(rate,p=>packets.push(p));
    enc.push(new Float32Array(rate));assert.equal(packets.length,0);
    enc.push(Float32Array.from({length:rate},(_,i)=>.1*Math.sin(i*2*Math.PI*440/rate)));
    assert(packets.length>=25&&packets.length<=27);
    assert(packets.every(p=>p.length===325&&p[0]===0xa1));
    const speech=packets.at(-1).slice(5).map(x=>x);assert(speech.some(x=>Math.abs(decode(x))>.05));
    const n=packets.length;enc.push(new Float32Array(rate));assert(packets.length-n<=5);
    enc.setEnabled(false);const after=packets.length;enc.push(new Float32Array(rate).fill(.2));assert.equal(packets.length,after);
  }
});
test('relay budget shuts down forwarding and reports budget',()=>{
  const room={clients:new Set()},rooms=new Map([['r',room]]);
  const relay=new VoiceRelayServer(rooms,{budgetBytes:1000});
  function client(id){const c={id,voice:true,readyState:1,bufferedAmount:0,out:[],send(x){this.out.push(x)}};relay.init(c);room.clients.add(c);return c}
  const a=client('u1'),b=client('u2');
  relay.control(a,room,{type:'vrelay-consent',allowed:true});relay.control(b,room,{type:'vrelay-consent',allowed:true});
  relay.control(a,room,{type:'vrelay-check',to:b.id,state:'failed'});
  const data=Buffer.alloc(325,0xff);data[0]=0xa1;
  relay.frame(a,room,data);assert.equal(b.out.filter(Buffer.isBuffer).length,1);
  relay.frame(a,room,data);assert(relay.exhausted);assert.equal(b.out.filter(Buffer.isBuffer).length,1);
  assert(!a.relayActive.size&&!b.relayActive.size);
  assert(b.out.filter(x=>typeof x==='string').map(JSON.parse).some(x=>x.type==='vrelay-wait'&&x.reason==='budget'));
});
test('real WebSocket relay respects consent, failed pair, rooms, throttle, recovery and leave',async()=>{
  const listener=net.createServer();listener.listen(0,'127.0.0.1');await once(listener,'listening');
  const port=listener.address().port;await new Promise(r=>listener.close(r));
  const child=spawn(process.execPath,['server.js'],{env:{...process.env,PORT:String(port),VOICE_ICE_SERVERS:'[]',VOICE_WSS_RELAY:'1'}});
  const sockets=[];
  try {
    await once(child.stdout,'data');
    async function client(room) {
      const ws=new WebSocket('ws://127.0.0.1:'+port+'/ws/'+room);sockets.push(ws);
      const messages=[],binary=[];
      ws.on('message',(x,isBinary)=>isBinary?binary.push(x):messages.push(JSON.parse(x.toString())));
      await once(ws,'open');
      const send=x=>ws.send(JSON.stringify(x));
      async function wait(f){for(let i=0;i<100;i++){const m=messages.find(f);if(m)return m;await delay(20)}throw Error(JSON.stringify(messages));}
      const {id}=await wait(m=>m.type==='hello');
      return {ws,messages,binary,id,send,wait};
    }
    const a=await client('roomtest'),b=await client('roomtest'),c=await client('roomtest'),d=await client('otherroom');
    const data=Buffer.alloc(325,0xff);data[0]=0xa1;
    const consent=(x,allowed)=>x.send({type:'vrelay-consent',allowed});
    const failed=(x,y)=>x.send({type:'vrelay-check',to:y.id,state:'failed'});
    const active=(x,y,state)=>x.wait(m=>m.type==='vrelay-state'&&m.id===y.id&&m.active===state);
    a.ws.send(data);await delay(100);assert(!b.binary.length);
    for(const x of [a,b,c,d]){x.send({type:'vjoin'});await x.wait(m=>m.type==='vpeers')}
    consent(a,true);consent(c,true);consent(d,true);failed(a,b);
    await b.wait(m=>m.type==='vrelay-wait'&&m.id===a.id&&m.reason==='consent');
    a.ws.send(data);await delay(100);assert(!b.binary.length);
    consent(b,true);await active(a,b,true);await active(b,a,true);
    a.ws.send(data);await delay(100);assert.equal(b.binary.length,1);assert(!c.binary.length&&!d.binary.length&&!a.binary.length);
    const expected=Buffer.concat([Buffer.from([0xa2,a.id.length]),Buffer.from(a.id),data.subarray(1)]);
    assert.deepEqual(b.binary[0],expected);
    a.ws.send(Buffer.alloc(100));a.ws.send(Buffer.alloc(325));await delay(100);assert.equal(b.binary.length,1);
    const n=b.binary.length;for(let i=0;i<40;i++)a.ws.send(data);
    await delay(100);assert(b.binary.length-n<=10,'rate limiter must drop burst');
    consent(b,false);await active(a,b,false);a.ws.send(data);const count=b.binary.length;await delay(100);assert.equal(b.binary.length,count);
    consent(b,true);await delay(100);assert.equal(a.messages.filter(m=>m.type==='vrelay-state'&&m.id===b.id).at(-1).active,true);
    a.send({type:'vrelay-check',to:b.id,state:'connected'});await delay(100);
    assert.equal(a.messages.filter(m=>m.type==='vrelay-state'&&m.id===b.id).at(-1).active,false);
    failed(a,c);await active(a,c,true);c.send({type:'vleave'});await active(a,c,false);
    failed(a,d);await delay(100);assert(!d.binary.length);
  } finally{sockets.forEach(s=>s.terminate());child.kill();}
});
