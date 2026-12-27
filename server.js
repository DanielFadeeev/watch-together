const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { VoiceRelayServer } = require('./voice-relay-server');

const PORT = process.env.PORT || 3000;
const PUB = path.join(__dirname, 'public');
const DEFAULT_ICE = [
  { urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' },
  { urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443', 'turn:openrelay.metered.ca:443?transport=tcp'],
    username: 'openrelayproject', credential: 'openrelayproject' },
];
let iceServers = DEFAULT_ICE;
if (process.env.VOICE_ICE_SERVERS) {
  try {
    iceServers = JSON.parse(process.env.VOICE_ICE_SERVERS);
    if (!Array.isArray(iceServers) || iceServers.length > 10 || iceServers.some(s =>
      !s || ![s.urls].flat().every(u => typeof u === 'string' && /^(stun|stuns|turn|turns):/.test(u)))) throw new Error();
  } catch { throw new Error('VOICE_ICE_SERVERS must contain a valid JSON array of ICE servers'); }
}
const VOICE_LIMIT = 8;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

// rooms: id -> { clients:Set, state:{videoId,playing,time,updatedAt} }
const rooms = new Map();
const rawBudget = Number(process.env.VOICE_RELAY_BUDGET_MB || 500);
const relayBudget = Number.isFinite(rawBudget) && rawBudget > 0 ? Math.min(1024,rawBudget)*1024*1024 : 500*1024*1024;
const relay = new VoiceRelayServer(rooms,{enabled:process.env.VOICE_WSS_RELAY!=='0',budgetBytes:relayBudget});

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/voice-config') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ iceServers, limit: VOICE_LIMIT, wssRelay: relay.enabled }));
  }
  let file = url === '/' || url.startsWith('/r/') ? 'index.html' : url.slice(1);
  const full = path.join(PUB, path.normalize(file));
  if (!full.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 65536 });

function currentTime(s) {
  return s.playing ? s.time + (Date.now() - s.updatedAt) / 1000 : s.time;
}
function broadcast(room, msg, except) {
  const data = JSON.stringify(msg);
  for (const c of room.clients) if (c !== except && c.readyState === 1) c.send(data);
}

let nextId = 1;
wss.on('connection', (ws, req) => {
  ws.id = 'u' + nextId++;
  const m = /^\/ws\/([\w-]{4,40})$/.exec(req.url.split('?')[0]);
  if (!m) return ws.close();
  const id = m[1];
  let room = rooms.get(id);
  if (!room) rooms.set(id, room = { clients: new Set(), chat: [], state: { videoId: null, playlistId: null, index: 0, playing: false, time: 0, updatedAt: Date.now() } });
  room.clients.add(ws); relay.init(ws);

  const send = (o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
  send({ type: 'state', ...room.state, time: currentTime(room.state) });
  send({ type: 'history', items: room.chat });
  send({ type: 'hello', id: ws.id });
  const voiceIds = () => [...room.clients].filter((c) => c.voice).map((c) => c.id);
  const sendVoice = () => {
    const ids = voiceIds();
    broadcast(room, { type: 'voice', count: ids.length });
    for (const c of room.clients) if (c.voice && c.readyState === 1)
      c.send(JSON.stringify({ type: 'vpeers', ids: ids.filter(id => id !== c.id) }));
  };
  sendVoice();
  broadcast(room, { type: 'users', count: room.clients.size });
  send({ type: 'users', count: room.clients.size });

  ws.on('message', (raw,isBinary) => {
    if(isBinary) return relay.frame(ws,room,raw);
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const s = room.state;
    const now = Date.now();
    ws.hits = (ws.hits || []).filter((t) => now - t < 3000); ws.hits.push(now);
    if (ws.hits.length > (['vsig','vrelay-consent','vrelay-check'].includes(msg.type) ? 240 : 60)) return; // ICE bursts with multiple peers
    if(relay.control(ws,room,msg)) return;
    if (msg.type === 'vjoin') {
      if (!ws.voice && voiceIds().length >= VOICE_LIMIT)
        return send({ type: 'vdenied', reason: 'Лимит голосового чата: ' + VOICE_LIMIT });
      ws.voice = true;
      return sendVoice();
    }
    if (msg.type === 'vleave') {
      if (!ws.voice) return;
      ws.voice = false; relay.leave(ws,room);
      return sendVoice();
    }
    if (msg.type === 'vsig') {
      const d = msg.data;
      if (!ws.voice || !d || typeof d !== 'object' || typeof msg.to !== 'string' || msg.to === ws.id) return;
      const isSdp = d.sdp && ['offer', 'answer'].includes(d.sdp.type) &&
        typeof d.sdp.sdp === 'string' && d.sdp.sdp.length <= 50000;
      const isIce = d.candidate && typeof d.candidate.candidate === 'string' &&
        d.candidate.candidate.length <= 2048;
      if (!isSdp && !isIce) return;
      for (const c of room.clients) if (c.voice && c.id === msg.to && c.readyState === 1)
        c.send(JSON.stringify({ type: 'vsig', from: ws.id, data: isSdp ? { sdp: d.sdp } : { candidate: d.candidate } }));
      return;
    }
    if (ws.hits.length > 15 && ['chat', 'react'].includes(msg.type)) return;
    if (msg.type === 'chat') {
      const text = String(msg.text || '').trim().slice(0, 300), name = String(msg.name || 'Аноним').trim().slice(0, 20) || 'Аноним';
      if (!text) return;
      const item = { name, text, ts: now };
      room.chat.push(item); if (room.chat.length > 50) room.chat.shift();
      return broadcast(room, { type: 'chat', ...item });
    }
    if (msg.type === 'react') {
      if (!['❤️', '😂', '🔥', '😮', '👍', '😢', '🎉', '💀'].includes(msg.emoji)) return;
      return broadcast(room, { type: 'react', emoji: msg.emoji });
    }
    if (msg.type === 'sync') return send({ type: 'state', ...s, time: currentTime(s), cmd: 'sync' });
    if (msg.type === 'loadlist' && typeof msg.playlistId === 'string' && /^[\w-]{10,60}$/.test(msg.playlistId)) {
      Object.assign(s, { videoId: null, playlistId: msg.playlistId, index: 0, playing: true, time: 0, updatedAt: Date.now() });
    } else if (msg.type === 'load' && typeof msg.videoId === 'string' && /^[\w-]{11}$/.test(msg.videoId)) {
      Object.assign(s, { videoId: msg.videoId, playlistId: null, index: 0, playing: true, time: 0, updatedAt: Date.now() });
    } else if (['play', 'pause', 'seek'].includes(msg.type) && typeof msg.time === 'number') {
      s.time = Math.max(0, msg.time);
      if (Number.isInteger(msg.index) && s.playlistId) s.index = msg.index;
      s.updatedAt = Date.now();
      if (msg.type === 'play') s.playing = true;
      if (msg.type === 'pause') s.playing = false;
    } else return;
    broadcast(room, { type: 'state', ...s, time: currentTime(s), cmd: msg.type }, ws);
  });

  ws.on('close', () => {
    room.clients.delete(ws);
    if (ws.voice) { ws.voice=false; relay.leave(ws,room); sendVoice(); }
    if (!room.clients.size) setTimeout(() => { if (!room.clients.size) rooms.delete(id); }, 600000);
    else broadcast(room, { type: 'users', count: room.clients.size });
  });
});

server.listen(PORT, '127.0.0.1', () => console.log(`http://localhost:${PORT}`));
