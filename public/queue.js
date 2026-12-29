// Очередь, история и кнопка «Далее» (состояние хранится на сервере комнаты).
(() => {
  const $ = (id) => document.getElementById(id);
  if (!$('qlist')) return;
  const send = (m) => window.roomSend && window.roomSend(m);
  const thumb = (it) => it.id ? 'https://i.ytimg.com/vi/' + it.id + '/mqdefault.jpg' : '';
  window.qAdd = (item) => send({ type: 'qadd', item });
  document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => {
    document.querySelectorAll('#tabs button').forEach(x => x.classList.toggle('on', x === b));
    document.querySelectorAll('.pane').forEach(p => p.classList.toggle('on', p.id === b.dataset.p));
  });
  $('nextbtn').onclick = () => send({ type: 'next' });
  $('qclear').onclick = () => send({ type: 'qclear' });
  function list(el, items, kind) {
    el.innerHTML = '';
    if (!items.length) { const e = document.createElement('div'); e.className = 'empty'; e.textContent = kind === 'q' ? 'Очередь пуста — добавь видео через 🔎' : 'Пока ничего'; el.appendChild(e); return; }
    items.forEach((it, i) => {
      const r = document.createElement('div'); r.className = 'qi';
      const img = document.createElement('img'); img.src = thumb(it); img.alt = ''; img.loading = 'lazy';
      const t = document.createElement('div'); t.className = 'qt'; t.textContent = (it.list ? '📂 ' : '') + (it.title || (it.list ? 'Плейлист' : it.id));
      r.append(img, t);
      r.onclick = () => send({ type: kind === 'q' ? 'qplay' : 'hplay', i });
      if (kind === 'q') { const x = document.createElement('button'); x.className = 'x'; x.textContent = '✕'; x.onclick = (e) => { e.stopPropagation(); send({ type: 'qremove', i }); }; r.appendChild(x); }
      el.appendChild(r);
    });
  }
  window.onRoomMsg = (m) => {
    if (m.type !== 'queue') return;
    list($('qlist'), m.queue, 'q'); list($('hlist'), m.hist, 'h');
    $('qn').textContent = m.queue.length ? '(' + m.queue.length + ')' : '';
    $('ntitle').textContent = m.title || 'Сейчас играет';
  };
  $('addurl').onclick = async () => {
    const raw = $('url').value.trim(); if (!raw) return;
    let u; try { u = new URL(/^https?:/.test(raw) ? raw : 'https://' + raw); } catch { return alert('Не похоже на ссылку YouTube'); }
    const list = u.searchParams.get('list');
    let id = u.hostname === 'youtu.be' ? u.pathname.slice(1, 12) : (u.searchParams.get('v') || '').slice(0, 11);
    if (!id && /^[\w-]{11}$/.test(raw)) id = raw;
    const item = id ? { id } : list ? { list } : null;
    if (!item) return alert('Не похоже на ссылку YouTube');
    try { const r = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://youtu.be/' + id)); item.title = (await r.json()).title; } catch {}
    $('url').value = ''; send({ type: 'qadd', item });
  };
})();
