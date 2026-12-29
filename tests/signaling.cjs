const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const WebSocket = require('ws');
const net = require('node:net');
const {once} = require('node:events');
const delay = ms => new Promise(r=>setTimeout(r,ms));
test('room membership, roster idempotence, same-room voice signaling, leave and chat',async()=>{
  const listener=net.createServer();listener.listen(0,'127.0.0.1');await once(listener,'listening');
  const port=listener.address().port;await new Promise(r=>listener.close(r));
  const child=spawn(process.execPath,['server.js'],{env:{...process.env,PORT:String(port),VOICE_ICE_SERVERS:'[]'}});
  const sockets=[];
  try {
    await once(child.stdout,'data');
    const config=await (await fetch('http://127.0.0.1:'+port+'/voice-config')).json();
    assert.deepEqual(config,{iceServers:[],limit:8,relay:false,wssRelay:true});
    async function client(room) {
      const ws=new WebSocket('ws://127.0.0.1:'+port+'/ws/'+room);sockets.push(ws);
      const messages=[];ws.on('message',x=>messages.push(JSON.parse(x.toString())));
      await once(ws,'open');
      const send=x=>ws.send(JSON.stringify(x));
      async function wait(f){for(let i=0;i<100;i++){const m=messages.find(f);if(m)return m;await delay(20)}throw Error(JSON.stringify(messages));}
      const {id}=await wait(m=>m.type==='hello');
      return {ws,messages,id,send,wait};
    }
    const a=await client('roomtest'), b=await client('roomtest'), c=await client('roomtest'), d=await client('otherroom');
    const signal={candidate:{candidate:'candidate:test',sdpMid:'0'}};
    a.send({type:'vjoin'}); await a.wait(m=>m.type==='vpeers');
    b.send({type:'vjoin'}); await a.wait(m=>m.type==='vpeers'&&m.ids.includes(b.id));await b.wait(m=>m.type==='vpeers'&&m.ids.includes(a.id));
    b.send({type:'vjoin'}); await delay(50);assert.equal(a.messages.filter(m=>m.type==='vpeers').at(-1).ids.length,1);
    a.send({type:'vsig',to:b.id,data:signal});await b.wait(m=>m.type==='vsig'&&m.from===a.id);
    c.send({type:'vsig',to:a.id,data:signal});a.send({type:'vsig',to:c.id,data:signal});d.send({type:'vjoin'});a.send({type:'vsig',to:d.id,data:signal});
    await delay(100);assert(!a.messages.some(m=>m.type==='vsig'&&m.from===c.id));assert(!c.messages.some(m=>m.type==='vsig'));assert(!d.messages.some(m=>m.type==='vsig'));
    b.send({type:'vleave'});await a.wait(m=>m.type==='voice'&&m.count===1);await delay(100);assert.equal(a.messages.filter(m=>m.type==='vpeers').at(-1).ids.length,0);
    a.send({type:'chat',name:'test',text:'hello'});await b.wait(m=>m.type==='chat'&&m.text==='hello');
    a.send({type:'react',emoji:'❤️'});await b.wait(m=>m.type==='react');
    a.send({type:'load',videoId:'abcdefghijk'});await b.wait(m=>m.type==='state'&&m.videoId==='abcdefghijk');
    b.send({type:'pause',time:4});await a.wait(m=>m.type==='state'&&m.cmd==='pause'&&m.time===4);
  } finally {sockets.forEach(s=>s.terminate());child.kill();}
});
