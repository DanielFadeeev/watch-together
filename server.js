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
  { urls: 'stun:stun.cloudflare.com:3478' },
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
// Необязательный надёжный TURN: METERED_DOMAIN (например myapp.metered.live) + METERED_API_KEY.
let turnCache = { t: 0, v: null };
async function getIce() {
  const d = process.env.METERED_DOMAIN, k = process.env.METERED_API_KEY;
  if (!d || !k) return iceServers;
  if (turnCache.v && Date.now() - turnCache.t < 600000) return turnCache.v;
  try {
    const r = await fetch('https://' + d + '/api/v1/turn/credentials?apiKey=' + encodeURIComponent(k), {signal: AbortSignal.timeout(8000)});
    const j = await r.json();
    if (r.ok && Array.isArray(j) && j.length && j.length <= 10 && j.every(s => s && [s.urls].flat().every(u => typeof u === 'string' && /^(stun|stuns|turn|turns):/.test(u)))) { turnCache = { t: Date.now(), v: [...iceServers, ...j] }; return turnCache.v; }
  } catch (e) { console.error('TURN fetch failed'); }
  return turnCache.v || iceServers;
}
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

// rooms: id -> { clients:Set, state:{videoId,playing,time,updatedAt} }
const rooms = new Map();
const rawBudget = Number(process.env.VOICE_RELAY_BUDGET_MB || 500);
const relayBudget = Number.isFinite(rawBudget) && rawBudget > 0 ? Math.min(1024,rawBudget)*1024*1024 : 500*1024*1024;
const relay = new VoiceRelayServer(rooms,{enabled:process.env.VOICE_WSS_RELAY!=='0',budgetBytes:relayBudget});

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/voice-config') {
    return getIce().then((ice) => jsonRes(res, 200, { iceServers: ice, limit: VOICE_LIMIT, relay: ice.some((x) => [x.urls].flat().some((u) => /^turns?:/.test(u))), wssRelay: relay.enabled }));
  }
  if (url === '/api/config') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ googleClientId: process.env.GOOGLE_CLIENT_ID || null }));
  }
  if (url === '/api/search') return handleSearch(req, res);
  let file = url === '/' || url.startsWith('/r/') ? 'index.html' : url.slice(1);
  const full = path.join(PUB, path.normalize(file));
  if (!full.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
});

const searchCache = new Map();
function jsonRes(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
async function searchYouTube(q) {
  const hit = searchCache.get(q);
  if (hit && Date.now() - hit.t < 300000) return hit.v;
  let items = [];
  const key = process.env.YOUTUBE_API_KEY;
  if (key) {
    const r = await fetch('https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=24&q=' +
      encodeURIComponent(q) + '&key=' + key);
    const j = await r.json();
    if (!r.ok) throw new Error(j.error && j.error.message || 'YouTube API error');
    items = (j.items || []).map(i => ({ id: i.id.videoId, title: i.snippet.title, channel: i.snippet.channelTitle,
      thumb: i.snippet.thumbnails && (i.snippet.thumbnails.medium || i.snippet.thumbnails.default).url }));
  } else { // без ключа: разбираем страницу результатов
    const r = await fetch('https://www.youtube.com/results?hl=ru&search_query=' + encodeURIComponent(q),
      { headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'ru' } });
    const html = await r.text();
    const m = html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
    if (!m) throw new Error('Не удалось получить результаты поиска');
    const walk = (o) => {
      if (!o || typeof o !== 'object') return;
      if (o.videoRenderer && o.videoRenderer.videoId) {
        const v = o.videoRenderer;
        items.push({ id: v.videoId, title: ((v.title.runs || [])[0] || {}).text || '',
          channel: ((v.ownerText && v.ownerText.runs || [])[0] || {}).text || '',
          thumb: 'https://i.ytimg.com/vi/' + v.videoId + '/mqdefault.jpg' });
      }
      for (const k in o) walk(o[k]);
    };
    walk(JSON.parse(m[1]));
    items = items.slice(0, 24);
  }
  searchCache.set(q, { t: Date.now(), v: items });
  if (searchCache.size > 200) searchCache.delete(searchCache.keys().next().value);
  return items;
}
async function handleSearch(req, res) {
  const q = (new URL(req.url, 'http://x').searchParams.get('q') || '').trim().slice(0, 100);
  if (!q) return jsonRes(res, 400, { error: 'empty query' });
  try { jsonRes(res, 200, { items: await searchYouTube(q) }); }
  catch (e) { jsonRes(res, 502, { error: e.message }); }
}

const wss = new WebSocketServer({ server, maxPayload: 65536 });

function queueMsg(room) { return { type: 'queue', queue: room.queue, hist: room.hist, title: room.state.title }; }
function pushHistory(room) {
  const s = room.state;
  if (!s.videoId && !s.playlistId) return;
  const top = room.hist[0];
  if (top && top.id === s.videoId && top.list === s.playlistId) return;
  room.hist.unshift({ id: s.videoId, list: s.playlistId, title: s.title }); room.hist.length = Math.min(room.hist.length, 50);
}
function startItem(room, it) {
  const s = room.state;
  pushHistory(room);
  Object.assign(s, { videoId: it.list ? null : it.id, playlistId: it.list || null, index: 0, playing: true, time: 0, updatedAt: Date.now(), title: it.title || null, ended: false });
  broadcast(room, { type: 'state', ...s, time: 0, cmd: 'load' });
  broadcast(room, queueMsg(room));
}
function cleanItem(m) {
  const title = String(m.title || '').slice(0, 150) || null;
  if (typeof m.id === 'string' && /^[\w-]{11}$/.test(m.id)) return { id: m.id, title };
  if (typeof m.list === 'string' && /^[\w-]{10,60}$/.test(m.list)) return { list: m.list, title };
  return null;
}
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
  if (!room) rooms.set(id, room = { clients: new Set(), chat: [], queue: [], hist: [], state: { title: null, ended: false, videoId: null, playlistId: null, index: 0, playing: false, time: 0, updatedAt: Date.now() } });
  const cid = (new URL(req.url, 'http://x').searchParams.get('c') || '').slice(0, 40);
  ws.cid = cid; ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  if (cid) for (const old of room.clients) if (old.cid === cid) { room.clients.delete(old); old.terminate(); } // зависший сокет той же вкладки
  relay.init(ws); room.clients.add(ws);

  const send = (o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
  send({ type: 'state', ...room.state, time: currentTime(room.state) });
  send({ type: 'history', items: room.chat });
  send(queueMsg(room));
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

  ws.on('message', (raw, isBinary) => {
    if (!room.clients.has(ws)) return;
    if (isBinary) return relay.frame(ws, room, raw);
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const s = room.state;
    const now = Date.now();
    ws.hits = (ws.hits || []).filter((t) => now - t < 3000); ws.hits.push(now);
    if (ws.hits.length > (['vsig','vrelay-consent','vrelay-check'].includes(msg.type) ? 240 : 60)) return; // ICE bursts with multiple peers
    if (relay.control(ws,room,msg)) return;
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
    if (msg.type === 'meta') {
      if (typeof msg.title === 'string' && (msg.videoId === s.videoId || (s.playlistId && !s.title && msg.videoId))) {
        if (!s.playlistId || !s.title) s.title = msg.title.slice(0, 150);
        broadcast(room, queueMsg(room));
      }
      return;
    }
    if (msg.type === 'qadd') {
      const it = cleanItem(msg.item || {}); if (!it || room.queue.length >= 100) return;
      if (!s.videoId && !s.playlistId) return startItem(room, it);
      room.queue.push(it); return broadcast(room, queueMsg(room));
    }
    if (msg.type === 'qremove') {
      if (Number.isInteger(msg.i) && room.queue[msg.i]) room.queue.splice(msg.i, 1);
      return broadcast(room, queueMsg(room));
    }
    if (msg.type === 'qclear') { room.queue = []; return broadcast(room, queueMsg(room)); }
    if (msg.type === 'qplay' && Number.isInteger(msg.i) && room.queue[msg.i]) return startItem(room, room.queue.splice(msg.i, 1)[0]);
    if (msg.type === 'hplay' && Number.isInteger(msg.i) && room.hist[msg.i]) return startItem(room, room.hist.splice(msg.i, 1)[0]);
    if (msg.type === 'next') { if (room.queue.length) startItem(room, room.queue.shift()); return; }
    if (msg.type === 'ended') {
      const key = s.playlistId ? s.playlistId + ':' + s.index : s.videoId;
      if (msg.key !== key || s.ended) return;
      s.ended = true;
      if (room.queue.length) startItem(room, room.queue.shift());
      return;
    }
    if (msg.type === 'sync') return send({ type: 'state', ...s, time: currentTime(s), cmd: 'sync' });
    if (msg.type === 'loadlist' && typeof msg.playlistId === 'string' && /^[\w-]{10,60}$/.test(msg.playlistId)) {
      pushHistory(room); Object.assign(s, { videoId: null, playlistId: msg.playlistId, index: 0, playing: true, time: 0, updatedAt: Date.now(), title: null, ended: false }); broadcast(room, queueMsg(room));
    } else if (msg.type === 'load' && typeof msg.videoId === 'string' && /^[\w-]{11}$/.test(msg.videoId)) {
      pushHistory(room); Object.assign(s, { videoId: msg.videoId, playlistId: null, index: 0, playing: true, time: 0, updatedAt: Date.now(), title: null, ended: false }); broadcast(room, queueMsg(room));
    } else if (['play', 'pause', 'seek'].includes(msg.type) && typeof msg.time === 'number') {
      s.time = Math.max(0, msg.time);
      if (Number.isInteger(msg.index) && s.playlistId) { if (msg.index !== s.index) s.ended = false; s.index = msg.index; }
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

setInterval(() => {
  for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; try { ws.ping(); } catch {} }
}, 15000);

server.listen(PORT, () => console.log(`http://localhost:${PORT}`));
