import { diff, Doc } from '/shared/crdt.js';

const $ = (id) => document.getElementById(id);
const COLORS = ['#e4572e', '#3a5bd9', '#1f8a4c', '#a23bec', '#c98a00', '#0f9fa8', '#d6336c', '#5c7a1f'];
const ANIMALS = ['Loutre', 'Renard', 'Hibou', 'Lynx', 'Castor', 'Héron', 'Blaireau', 'Mésange', 'Belette', 'Chamois'];

const pick = (list) => list[Math.floor(Math.random() * list.length)];
const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const initials = (name) => name.split(/\s+/).map((w) => w[0] ?? '').join('').slice(0, 2).toUpperCase();

function debounce(fn, ms) {
  let timer;
  const run = () => {
    clearTimeout(timer);
    timer = null;
    fn();
  };
  const call = () => {
    clearTimeout(timer);
    timer = setTimeout(run, ms);
  };
  call.flush = () => timer && run();
  return call;
}

// ------------------------------------------------------------------ utilisateur

function loadUser() {
  try {
    const saved = JSON.parse(localStorage.getItem('weave:user'));
    if (saved?.name && saved?.color) return saved;
  } catch {}
  const user = { name: `${pick(ANIMALS)} ${Math.floor(Math.random() * 90 + 10)}`, color: pick(COLORS) };
  localStorage.setItem('weave:user', JSON.stringify(user));
  return user;
}

const user = loadUser();

function avatar(u) {
  const el = document.createElement('span');
  el.className = 'avatar';
  el.style.background = u.color;
  el.textContent = initials(u.name);
  el.title = u.name;
  return el;
}

function renderMe() {
  const me = $('me');
  me.replaceChildren(avatar(user), document.createTextNode(user.name));
}

renderMe();

// ------------------------------------------------------------------ accueil

async function openHome() {
  $('home').hidden = false;
  $('new-name').value = `notes-${Math.random().toString(36).slice(2, 7)}`;
  $('new-doc').addEventListener('submit', (e) => {
    e.preventDefault();
    location.href = `/doc/${encodeURIComponent($('new-name').value.trim())}`;
  });
  const list = $('doc-list');
  try {
    const docs = await (await fetch('/api/docs')).json();
    if (!docs.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = 'Aucun document pour le moment.';
      list.append(li);
    }
    for (const d of docs) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = `/doc/${d.name}`;
      const meta = document.createElement('span');
      meta.className = 'meta';
      meta.textContent = `${d.chars} car. · ${d.peers} en ligne`;
      const name = document.createElement('div');
      name.className = 'name';
      name.textContent = d.name;
      const preview = document.createElement('div');
      preview.className = 'preview';
      preview.textContent = d.preview || '(vide)';
      a.append(meta, name, preview);
      li.append(a);
      list.append(li);
    }
  } catch {
    list.textContent = 'Serveur injoignable.';
  }
}

// ------------------------------------------------------------------ éditeur

function openEditor(name) {
  document.title = `${name} · weave`;
  for (const id of ['editor-view', 'doc-title', 'status', 'offline', 'replay-toggle']) $(id).hidden = false;
  $('doc-title').textContent = name;

  const ta = $('text');
  const overlay = $('overlay');
  const storageKey = `weave:doc:${name}`;

  // Le document local est rechargé depuis le navigateur : les éditions faites hors ligne
  // survivent à un rechargement et partent au serveur à la prochaine connexion.
  const doc = new Doc();
  try {
    doc.applyRemote(JSON.parse(localStorage.getItem(storageKey) ?? '[]'));
  } catch {}
  ta.value = doc.text();

  const peers = new Map();
  let ws = null;
  let online = false;
  let offlineMode = false;
  let retry = 0;
  let composing = false;
  let queued = [];
  let replaying = false;

  const save = debounce(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(doc.log));
    } catch {
      // quota dépassé : le serveur reste la source de vérité
    }
  }, 400);
  addEventListener('beforeunload', () => save.flush());

  function send(message) {
    if (online && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  }

  function setStatus(state) {
    const labels = { online: 'En ligne', connecting: 'Connexion…', offline: 'Hors ligne' };
    $('status').className = `status ${state}`;
    $('status').textContent = labels[state];
  }

  function connect() {
    if (offlineMode) return;
    setStatus('connecting');
    const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws = socket;
    socket.onopen = () => socket.send(JSON.stringify({ type: 'hello', doc: name, vector: doc.stateVector(), user }));
    socket.onmessage = (event) => handle(JSON.parse(event.data));
    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      online = false;
      peers.clear();
      renderPeers();
      renderOverlay();
      if (offlineMode) return setStatus('offline');
      setStatus('connecting');
      setTimeout(connect, Math.min(5000, 250 * 2 ** retry++));
    };
  }

  function handle(msg) {
    switch (msg.type) {
      case 'welcome': {
        online = true;
        retry = 0;
        setStatus('online');
        for (const p of msg.peers) peers.set(p.id, p);
        remote(msg.ops);
        // Ce que le serveur n'a pas encore : éditions hors ligne, ou perdues en route.
        const missing = doc.opsSince(msg.vector);
        if (missing.length) send({ type: 'ops', ops: missing });
        renderPeers();
        sendPresence();
        break;
      }
      case 'ops':
        remote(msg.ops);
        break;
      case 'join':
        peers.set(msg.id, { id: msg.id, user: msg.user, cursor: null });
        renderPeers();
        break;
      case 'presence':
        peers.set(msg.id, { id: msg.id, user: msg.user, cursor: msg.cursor });
        renderOverlay();
        break;
      case 'leave':
        peers.delete(msg.id);
        renderPeers();
        renderOverlay();
        break;
    }
  }

  /** Applique des opérations distantes sans déplacer le curseur local. */
  function remote(ops) {
    if (!ops.length) return;
    if (composing) {
      queued.push(...ops); // ne pas casser une saisie IME en cours
      return;
    }
    const start = doc.anchorAt(ta.selectionStart);
    const end = doc.anchorAt(ta.selectionEnd);
    const direction = ta.selectionDirection;
    const applied = doc.applyRemote(ops);
    if (applied.length && !replaying) {
      const scroll = ta.scrollTop;
      ta.value = doc.text();
      ta.setSelectionRange(doc.resolve(start), doc.resolve(end), direction);
      ta.scrollTop = scroll;
    }
    if (applied.length) save();
    if (replaying) $('replay-range').max = doc.log.length;
    renderOverlay();
    renderStats();
  }

  /** Transforme la modification de la zone de texte en opérations du CRDT. */
  function commitLocal() {
    if (replaying) return;
    const before = doc.text();
    const after = ta.value;
    if (before === after) return;
    const [pos, removed, inserted] = diff(before, after, ta.selectionEnd);
    const ops = [...doc.delete(pos, removed), ...doc.insert(pos, inserted)];
    send({ type: 'ops', ops });
    save();
    renderOverlay();
    renderStats();
    sendPresence();
  }

  ta.addEventListener('input', (e) => {
    if (!e.isComposing && !composing) commitLocal();
  });
  ta.addEventListener('compositionstart', () => (composing = true));
  ta.addEventListener('compositionend', () => {
    composing = false;
    commitLocal();
    const pending = queued;
    queued = [];
    remote(pending);
  });
  ta.addEventListener('scroll', () => (overlay.scrollTop = ta.scrollTop));
  // Tab insère une tabulation plutôt que de quitter l'éditeur.
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey && !replaying) {
      e.preventDefault();
      ta.setRangeText('\t', ta.selectionStart, ta.selectionEnd, 'end');
      commitLocal();
    }
  });

  // ---------------------------------------------------------------- présence

  let presenceTimer = null;
  function sendPresence() {
    if (presenceTimer) return;
    presenceTimer = setTimeout(() => {
      presenceTimer = null;
      const focused = document.activeElement === ta && !replaying;
      send({
        type: 'presence',
        cursor: focused ? { anchor: doc.anchorAt(ta.selectionStart), head: doc.anchorAt(ta.selectionEnd) } : null,
      });
    }, 40);
  }
  document.addEventListener('selectionchange', () => document.activeElement === ta && sendPresence());
  for (const event of ['focus', 'blur', 'select', 'keyup', 'mouseup']) ta.addEventListener(event, sendPresence);

  function renderPeers() {
    $('peers').replaceChildren(...[...peers.values()].map((p) => avatar(p.user)));
    renderStats();
  }

  /** Calque sous la zone de texte : sélections et curseurs des autres participants. */
  function renderOverlay() {
    const text = ta.value;
    const ranges = [];
    if (!replaying) {
      for (const p of peers.values()) {
        if (!p.cursor) continue;
        const a = Math.min(doc.resolve(p.cursor.anchor), text.length);
        const h = Math.min(doc.resolve(p.cursor.head), text.length);
        ranges.push({ from: Math.min(a, h), to: Math.max(a, h), caret: h, user: p.user });
      }
    }
    const cuts = new Set([0, text.length]);
    for (const r of ranges) cuts.add(r.from).add(r.to).add(r.caret);
    const points = [...cuts].sort((x, y) => x - y);
    let html = '';
    for (let i = 0; i < points.length; i++) {
      const at = points[i];
      for (const r of ranges) {
        if (r.caret === at) {
          html += `<span class="caret" style="--c:${r.user.color}"><span class="label">${escapeHtml(r.user.name)}</span></span>`;
        }
      }
      if (i + 1 === points.length) break;
      const segment = escapeHtml(text.slice(at, points[i + 1]));
      const cover = ranges.find((r) => r.from <= at && at < r.to);
      html += cover ? `<mark style="--c:${cover.user.color}">${segment}</mark>` : segment;
    }
    overlay.innerHTML = html + '\n​';
    overlay.scrollTop = ta.scrollTop;
  }

  function renderStats() {
    const parts = [
      `${doc.length} caractères`,
      `${doc.log.length} opérations`,
      `${peers.size + 1} participant${peers.size ? 's' : ''}`,
      `client ${doc.client}`,
    ];
    if (doc.pending.size) parts.push(`${doc.pending.size} en attente`);
    $('stats').replaceChildren(...parts.map((p) => Object.assign(document.createElement('span'), { textContent: p })));
  }

  // ---------------------------------------------------------------- hors ligne

  $('offline').addEventListener('click', () => {
    offlineMode = !offlineMode;
    $('offline').classList.toggle('active', offlineMode);
    $('offline').querySelector('span').textContent = offlineMode ? 'Revenir en ligne' : 'Passer hors ligne';
    if (offlineMode) {
      ws?.close();
      setStatus('offline');
    } else {
      connect();
    }
  });

  // ---------------------------------------------------------------- historique

  const range = $('replay-range');
  let replayDoc = null;
  let replayPos = 0;
  let playTimer = null;

  function showReplay(k) {
    if (!replayDoc || k < replayPos) {
      replayDoc = new Doc('replay');
      replayPos = 0;
    }
    replayDoc.applyRemote(doc.log.slice(replayPos, k));
    replayPos = k;
    ta.value = replayDoc.text();
    $('replay-label').textContent = `${k} / ${doc.log.length}`;
  }

  function stopPlay() {
    clearInterval(playTimer);
    playTimer = null;
    $('replay-play').textContent = 'Lecture';
  }

  $('replay-toggle').addEventListener('click', () => {
    replaying = !replaying;
    $('replay-toggle').classList.toggle('active', replaying);
    $('replay').hidden = !replaying;
    $('editor').classList.toggle('replaying', replaying);
    ta.readOnly = replaying;
    if (replaying) {
      range.max = doc.log.length;
      range.value = doc.log.length;
      showReplay(doc.log.length);
      sendPresence();
    } else {
      stopPlay();
      replayDoc = null;
      ta.value = doc.text();
    }
    renderOverlay();
  });

  range.addEventListener('input', () => {
    stopPlay();
    showReplay(Number(range.value));
  });

  $('replay-play').addEventListener('click', () => {
    if (playTimer) return stopPlay();
    if (Number(range.value) >= doc.log.length) range.value = 0;
    $('replay-play').textContent = 'Pause';
    const step = Math.max(1, Math.round(doc.log.length / 400));
    playTimer = setInterval(() => {
      const next = Math.min(doc.log.length, Number(range.value) + step);
      range.value = next;
      showReplay(next);
      if (next >= doc.log.length) stopPlay();
    }, 16);
  });

  new ResizeObserver(renderOverlay).observe(ta);
  renderStats();
  renderOverlay();
  connect();
  ta.focus();
}

// ------------------------------------------------------------------ démarrage

$('me').addEventListener('click', () => {
  const next = prompt('Votre nom', user.name)?.trim();
  if (!next) return;
  user.name = next.slice(0, 40);
  localStorage.setItem('weave:user', JSON.stringify(user));
  location.reload();
});

const route = location.pathname.match(/^\/doc\/([\w-]{1,64})$/);
if (route) openEditor(route[1]);
else openHome();
