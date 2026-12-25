const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUB = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

// rooms: id -> { clients:Set, state:{videoId,playing,time,updatedAt} }
const rooms = new Map();

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  let file = url === '/' || url.startsWith('/r/') ? 'index.html' : url.slice(1);
  const full = path.join(PUB, path.normalize(file));
  if (!full.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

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
  room.clients.add(ws);

  const send = (o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
  send({ type: 'state', ...room.state, time: currentTime(room.state) });
  send({ type: 'history', items: room.chat });
  send({ type: 'hello', id: ws.id });
  const voiceIds = () => [...room.clients].filter((c) => c.voice).map((c) => c.id);
  const sendVoice = () => broadcast(room, { type: 'voice', count: voiceIds().length });
  sendVoice();
  broadcast(room, { type: 'users', count: room.clients.size });
  send({ type: 'users', count: room.clients.size });

  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    const s = room.state;
    const now = Date.now();
    ws.hits = (ws.hits || []).filter((t) => now - t < 3000); ws.hits.push(now);
    if (ws.hits.length > 60) return; // анти-флуд
    if (msg.type === 'vjoin') {
      const others = voiceIds().filter((i) => i !== ws.id);
      ws.voice = true;
      send({ type: 'vpeers', ids: others });
      return sendVoice();
    }
    if (msg.type === 'vleave') { ws.voice = false; broadcast(room, { type: 'vleft', id: ws.id }); return sendVoice(); }
    if (msg.type === 'vsig') {
      for (const c of room.clients) if (c.id === msg.to && c.readyState === 1) c.send(JSON.stringify({ type: 'vsig', from: ws.id, data: msg.data }));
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
    if (ws.voice) { broadcast(room, { type: 'vleft', id: ws.id }); sendVoice(); }
    if (!room.clients.size) setTimeout(() => { if (!room.clients.size) rooms.delete(id); }, 600000);
    else broadcast(room, { type: 'users', count: room.clients.size });
  });
});

server.listen(PORT, () => console.log(`http://localhost:${PORT}`));
