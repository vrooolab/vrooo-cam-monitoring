const POLL_MS = 3000;
const BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'; // GIF 1x1 transparan yang sah

// kunci status -> [label, kelas warna]. Label selalu tampil, warna hanya pelengkap.
const STATES = {
  streaming: ['Live', 'ok'],
  starting: ['Menyambung', 'info'],
  idle: ['Siaga', 'info'],
  no_camera: ['Kamera tidak ada', 'warn'],
  error: ['Galat', 'bad'],
  offline: ['Offline', 'bad'],
  disabled: ['Nonaktif', 'muted'],
  paused: ['Dijeda', 'muted'],
};

const grid = document.getElementById('grid');
const banner = document.getElementById('banner');
const summary = document.getElementById('summary');
const updated = document.getElementById('updated');
const toggleAll = document.getElementById('toggle-all');
const tiles = new Map();
let csrf = '';
let allPaused = false;
let tabHidden = document.hidden;

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

function buildTile(d) {
  const root = el('article', 'tile');
  const head = el('header', 'tile-head');
  const titles = el('div');
  titles.append(el('h2', '', d.label), el('p', 'host muted', `${d.host}:${d.port}`));
  const chip = el('span', 'chip muted', '…');
  head.append(titles, chip);

  const view = el('div', 'view');
  const img = el('img');
  img.alt = `Kamera ${d.label}`;
  img.src = BLANK;
  const overlay = el('div', 'overlay');
  const overlayTitle = el('strong');
  const overlayDetail = el('span', 'muted');
  overlay.append(overlayTitle, overlayDetail);
  view.append(img, overlay);

  const stats = el('dl', 'stats');
  const statNodes = {};
  for (const [key, label] of [['res', 'Resolusi'], ['fps', 'FPS'], ['age', 'Frame terakhir'], ['temp', 'Suhu CPU']]) {
    const wrap = el('div');
    statNodes[key] = el('dd', '', '–');
    wrap.append(el('dt', '', label), statNodes[key]);
    stats.append(wrap);
  }

  const actions = el('div', 'actions');
  const pause = el('button', 'btn small', 'Jeda');
  pause.type = 'button';
  const snap = el('a', 'btn small', 'Foto');
  const full = el('button', 'btn small', 'Layar penuh');
  full.type = 'button';
  actions.append(pause, snap, full);

  root.append(head, view, stats, actions);
  grid.append(root);

  const tile = {
    id: d.id, root, chip, img, overlay, overlayTitle, overlayDetail, statNodes, pause, snap,
    streaming: false, paused: false, canStream: false, rev: 0, last: null,
  };

  img.addEventListener('load', () => { if (tile.streaming && img.currentSrc.includes('/stream/')) hideOverlay(tile); });
  img.addEventListener('error', () => {
    if (!tile.streaming) return;
    tile.streaming = false;
    img.src = BLANK;
    showOverlay(tile, 'Aliran terputus', 'Mencoba menyambung lagi…');
  });
  pause.addEventListener('click', () => { tile.paused = !tile.paused; render(tile); });
  snap.addEventListener('click', (event) => {
    if (!tile.canStream) { event.preventDefault(); return; }
    snap.href = `/snapshot/${encodeURIComponent(tile.id)}`;
    snap.download = `${tile.id}-${new Date().toISOString().replace(/[:.]/g, '-')}.jpg`;
  });
  full.addEventListener('click', () => view.requestFullscreen?.());
  tiles.set(d.id, tile);
  return tile;
}

function showOverlay(tile, title, detail = '') {
  tile.overlayTitle.textContent = title;
  tile.overlayDetail.textContent = detail;
  tile.overlay.hidden = false;
}
function hideOverlay(tile) {
  tile.overlay.hidden = true;
}

function derive(d) {
  if (!d.enabled) return { key: 'disabled', title: 'Dinonaktifkan', detail: 'Ubah "enabled" di config/devices.json untuk mengaktifkan.', canStream: false };
  if (!d.reachable) return { key: 'offline', title: 'Perangkat tidak terjangkau', detail: d.error ?? '', canStream: false };
  const state = d.agent.state;
  if (state === 'no_camera') return { key: 'no_camera', title: 'Kamera USB tidak terdeteksi', detail: d.agent.error ?? '', canStream: false };
  return { key: state, title: state === 'error' ? 'Kamera bermasalah' : '', detail: state === 'error' ? (d.agent.error ?? '') : '', canStream: true };
}

function setChip(tile, key) {
  const [label, tone] = STATES[key] ?? [key, 'muted'];
  tile.chip.textContent = label;
  tile.chip.className = `chip ${tone}`;
}

function setStats(tile, agent) {
  const n = tile.statNodes;
  n.res.textContent = agent?.resolution ? `${agent.resolution.width}×${agent.resolution.height}` : '–';
  n.fps.textContent = agent && agent.state === 'streaming' ? agent.fps.toFixed(1) : '–';
  n.age.textContent = agent?.lastFrameAgeMs != null ? `${(agent.lastFrameAgeMs / 1000).toFixed(1)} s lalu` : '–';
  n.temp.textContent = agent?.tempC != null ? `${agent.tempC.toFixed(1)} °C` : '–';
}

function detach(tile) {
  if (tile.streaming || tile.img.src !== BLANK) tile.img.src = BLANK;
  tile.streaming = false;
}

function render(tile) {
  const d = tile.last;
  if (!d) return;
  const info = derive(d);
  tile.canStream = info.canStream;
  setStats(tile, d.agent);
  tile.pause.textContent = tile.paused ? 'Lanjutkan' : 'Jeda';
  tile.pause.disabled = !info.canStream;
  tile.snap.classList.toggle('disabled', !info.canStream);
  tile.snap.setAttribute('aria-disabled', String(!info.canStream));

  if (!info.canStream) {
    detach(tile);
    setChip(tile, info.key);
    showOverlay(tile, info.title, info.detail);
    return;
  }
  if (tile.paused || allPaused || tabHidden) {
    detach(tile);
    setChip(tile, 'paused');
    showOverlay(tile, tabHidden ? 'Dijeda (tab tidak aktif)' : 'Dijeda', 'Klik Lanjutkan untuk menampilkan kamera.');
    return;
  }
  setChip(tile, info.key);
  if (!tile.streaming) {
    tile.streaming = true;
    showOverlay(tile, 'Menyambung ke kamera…', info.detail);
    tile.img.src = `/stream/${encodeURIComponent(tile.id)}?r=${++tile.rev}`;
  } else if (info.key === 'error') {
    showOverlay(tile, info.title, info.detail);
  }
}

function renderSummary(devices) {
  const live = devices.filter((d) => d.reachable && d.agent?.state === 'streaming').length;
  const online = devices.filter((d) => d.reachable).length;
  summary.textContent = `${online} dari ${devices.filter((d) => d.enabled).length} perangkat terjangkau, ${live} sedang menayangkan kamera.`;
}

async function poll() {
  try {
    const r = await fetch('/api/devices', { cache: 'no-store' });
    if (r.status === 401) { location.href = '/login'; return; }
    if (!r.ok) throw new Error(`status ${r.status}`);
    const { devices, at } = await r.json();
    banner.hidden = true;
    for (const d of devices) {
      const tile = tiles.get(d.id) ?? buildTile(d);
      tile.last = d;
      render(tile);
    }
    renderSummary(devices);
    updated.textContent = `Diperbarui ${new Date(at).toLocaleTimeString('id-ID')}`;
  } catch (err) {
    banner.textContent = `Dashboard tidak dapat dihubungi (${err.message}). Mencoba lagi…`;
    banner.hidden = false;
  } finally {
    setTimeout(poll, POLL_MS);
  }
}

toggleAll.addEventListener('click', () => {
  allPaused = !allPaused;
  toggleAll.textContent = allPaused ? 'Lanjutkan semua' : 'Jeda semua';
  for (const tile of tiles.values()) render(tile);
});

// Hemat bandwidth dan CPU Pi: hentikan aliran saat tab tidak terlihat.
document.addEventListener('visibilitychange', () => {
  tabHidden = document.hidden;
  for (const tile of tiles.values()) render(tile);
});

document.getElementById('logout').addEventListener('click', async () => {
  await fetch('/logout', { method: 'POST', headers: { 'x-csrf-token': csrf } });
  location.href = '/login';
});

const me = await fetch('/api/me', { cache: 'no-store' });
if (me.status === 401) {
  location.href = '/login';
} else {
  const info = await me.json();
  csrf = info.csrf;
  document.getElementById('user').textContent = info.user;
  poll();
}
