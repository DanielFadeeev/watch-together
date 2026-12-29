// Поиск YouTube и (опционально) вход через Google для своих лайков/плейлистов/подписок.
(() => {
  const $ = (id) => document.getElementById(id);
  if (!$('browse')) return;
  let token = null, clientId = null, tc = null;
  const res = $('bres');
  const note = (t) => { res.innerHTML = ''; const d = document.createElement('div'); d.className = 'bnote'; d.textContent = t; res.appendChild(d); };
  function pick(link) {
    $('url').value = link; $('go').click(); $('bm').hidden = true;
  }
  function render(items) {
    res.innerHTML = '';
    if (!items.length) return note('Ничего не найдено');
    for (const it of items) {
      const c = document.createElement('div'); c.className = 'card';
      const img = document.createElement('img'); img.src = it.thumb || ''; img.loading = 'lazy';
      const d = document.createElement('div'); d.textContent = it.title;
      const s = document.createElement('small'); s.textContent = it.channel || ''; d.appendChild(s);
      const q = document.createElement('button'); q.className = 'addq'; q.textContent = '＋ В очередь'; q.title = 'Добавить в очередь';
      q.onclick = (ev) => { ev.stopPropagation(); window.qAdd && window.qAdd(it.list ? { list: it.list, title: it.title } : { id: it.id, title: it.title }); q.textContent = '✓'; };
      c.append(img, d, q);
      c.onclick = () => pick(it.list ? 'https://www.youtube.com/playlist?list=' + it.list : 'https://youtu.be/' + it.id);
      res.appendChild(c);
    }
  }
  async function search(q) {
    note('Ищем…');
    try {
      const r = await fetch('/api/search?q=' + encodeURIComponent(q)); const j = await r.json();
      if (!r.ok) throw new Error(j.error); render(j.items);
    } catch (e) { note('Ошибка поиска: ' + e.message); }
  }
  async function yt(path) {
    const r = await fetch('https://www.googleapis.com/youtube/v3/' + path, { headers: { Authorization: 'Bearer ' + token } });
    const j = await r.json(); if (!r.ok) throw new Error(j.error && j.error.message || r.status); return j;
  }
  const th = (s) => s && (s.medium || s.default || {}).url;
  const vid = (i) => ({ id: i.id, title: i.snippet.title, channel: i.snippet.channelTitle, thumb: th(i.snippet.thumbnails) });
  async function tab(t) {
    note('Загрузка…');
    try {
      if (t === 'liked') render((await yt('videos?part=snippet&myRating=like&maxResults=24')).items.map(vid));
      if (t === 'lists') render((await yt('playlists?part=snippet&mine=true&maxResults=50')).items.map(i => ({ list: i.id, title: i.snippet.title, channel: 'Плейлист', thumb: th(i.snippet.thumbnails) })));
      if (t === 'subs') {
        const subs = (await yt('subscriptions?part=snippet&mine=true&maxResults=12&order=relevance')).items;
        const out = [];
        for (const s of subs) {
          const up = 'UU' + s.snippet.resourceId.channelId.slice(2);
          try { (await yt('playlistItems?part=snippet&maxResults=2&playlistId=' + up)).items.forEach(i => out.push({ id: i.snippet.resourceId.videoId, title: i.snippet.title, channel: i.snippet.channelTitle, thumb: th(i.snippet.thumbnails) })); } catch {}
        }
        render(out);
      }
    } catch (e) { note('Ошибка: ' + e.message); }
  }
  $('browse').onclick = () => { $('bm').hidden = false; $('bq').focus(); };
  $('bclose').onclick = () => { $('bm').hidden = true; };
  $('bm').onclick = (e) => { if (e.target === $('bm')) $('bm').hidden = true; };
  $('bform').onsubmit = (e) => { e.preventDefault(); const q = $('bq').value.trim(); if (q) search(q); };
  document.querySelectorAll('#btabs button').forEach(b => b.onclick = () => tab(b.dataset.t));
  fetch('/api/config').then(r => r.json()).then(c => {
    clientId = c.googleClientId; if (!clientId) return;
    const s = document.createElement('script'); s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
    s.onload = () => {
      tc = google.accounts.oauth2.initTokenClient({
        client_id: clientId, scope: 'https://www.googleapis.com/auth/youtube.readonly',
        callback: (r) => { if (r.access_token) { token = r.access_token; $('bacc').hidden = true; $('btabs').hidden = false; tab('liked'); } },
      });
      $('bacc').hidden = false;
    };
    document.head.appendChild(s);
  }).catch(() => {});
  $('bacc').onclick = () => tc && tc.requestAccessToken();
})();
