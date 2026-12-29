const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const net=require('node:net');
const WebSocket=require('ws');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
test('current queue/history and CID replacement coexist with voice relay',async()=>{
  const listener=net.createServer();listener.listen(0,'127.0.0.1');await once(listener,'listening');
  const port=listener.address().port;await new Promise(r=>listener.close(r));
  const child=spawn(process.execPath,['server.js'],{env:{...process.env,PORT:String(port),VOICE_ICE_SERVERS:'[]',VOICE_WSS_RELAY:'1'}});
  const sockets=[];
  try {
    await once(child.stdout,'data');
    const origin='http://127.0.0.1:'+port;
    assert.equal((await fetch(origin+'/api/config')).status,200);
    for(const f of ['/browse.js','/queue.js','/voice.js','/voice-relay.js','/voice-relay-codec.js','/voice-relay-worklet.js'])assert.equal((await fetch(origin+f)).status,200);
    async function client(cid){
      const ws=new WebSocket('ws://127.0.0.1:'+port+'/ws/roomtest?c='+cid);sockets.push(ws);
      const messages=[],binary=[]; ws.on('message',(data,b)=>b?binary.push(data):messages.push(JSON.parse(data)));
      await once(ws,'open');
      const send=x=>ws.send(JSON.stringify(x));
      async function wait(f){for(let i=0;i<100;i++){const m=messages.find(f);if(m)return m;await delay(20)}throw Error(JSON.stringify(messages));}
      const {id}=await wait(m=>m.type==='hello');return {ws,messages,binary,id,send,wait};
    }
    const a=await client('alice'),b=await client('bob');
    for(const c of [a,b]){c.send({type:'vjoin'});await c.wait(m=>m.type==='vpeers');c.send({type:'vrelay-consent',allowed:true});}
    a.send({type:'vrelay-check',to:b.id,state:'failed'});await b.wait(m=>m.type==='vrelay-state'&&m.active);
    a.send({type:'qadd',item:{id:'aaaaaaaaaaa',title:'First'}});await b.wait(m=>m.type==='state'&&m.videoId==='aaaaaaaaaaa');
    a.send({type:'qadd',item:{id:'bbbbbbbbbbb',title:'Second'}});await b.wait(m=>m.type==='queue'&&m.queue[0]?.id==='bbbbbbbbbbb');
    a.send({type:'next'});await b.wait(m=>m.type==='state'&&m.videoId==='bbbbbbbbbbb');
    await b.wait(m=>m.type==='queue'&&m.hist[0]?.id==='aaaaaaaaaaa');
    a.send({type:'chat',name:'test',text:'chat remains'});await b.wait(m=>m.type==='chat'&&m.text==='chat remains');
    const data=Buffer.alloc(325,0xff);data[0]=0xa1;b.ws.send(data);await delay(150);assert.equal(a.binary.length,1);
    const a2=await client('alice');await a2.wait(m=>m.type==='users'&&m.count===2);await a2.wait(m=>m.type==='queue'&&m.hist[0]?.id==='aaaaaaaaaaa');
    assert.notEqual(a.id,a2.id);assert.equal(a.ws.readyState,WebSocket.CLOSED);
    await b.wait(m=>m.type==='vrelay-state'&&m.id===a.id&&!m.active);
    b.ws.send(data);await delay(150);assert.equal(a2.binary.length,0);
    a2.send({type:'hplay',i:0});await b.wait(m=>m.type==='state'&&m.videoId==='aaaaaaaaaaa'&&m.cmd==='load');
    a2.send({type:'pause',time:7});await b.wait(m=>m.type==='state'&&m.cmd==='pause'&&m.time===7);
    assert.equal(b.messages.filter(m=>m.type==='users').at(-1).count,2);
  } finally {sockets.forEach(s=>s.terminate());child.kill();}
});
