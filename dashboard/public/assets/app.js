const POLL_MS = 3000;
const DET_POLL_MS = 700;

// Kelas yang terdaftar di engine VROOO. Warna hanya pelengkap: label teks selalu ada di kotak.
const CLASSES = [
  ['motorcycle', 'Motor', '#ffb020'],
  ['car', 'Mobil', '#4ea1ff'],
  ['heavy', 'Berat', '#ff6b6b'],
];
const CLASS_STYLE = Object.fromEntries(CLASSES.map(([id, label, color]) => [id, { label, color }]));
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
  const canvas = el('canvas', 'det-canvas');
  canvas.setAttribute('aria-hidden', 'true');
  const overlay = el('div', 'overlay');
  const overlayTitle = el('strong');
  const overlayDetail = el('span', 'muted');
  overlay.append(overlayTitle, overlayDetail);
  view.append(img, canvas, overlay);

  const stats = el('dl', 'stats');
  const statNodes = {};
  for (const [key, label] of [['res', 'Resolusi'], ['fps', 'FPS'], ['age', 'Frame terakhir'], ['temp', 'Suhu CPU']]) {
    const wrap = el('div');
    statNodes[key] = el('dd', '', '–');
    wrap.append(el('dt', '', label), statNodes[key]);
    stats.append(wrap);
  }

  const det = el('div', 'det');
  const detNodes = {};
  for (const [key, label] of [['now', 'Di frame'], ['total', 'Total unik'], ['linePos', 'Garis →'], ['lineNeg', 'Garis ←']]) {
    const row = el('div', 'det-row');
    detNodes[key] = el('span', 'det-vals', '–');
    row.append(el('span', 'det-label', label), detNodes[key]);
    detNodes[`${key}Row`] = row;
    det.append(row);
  }
  detNodes.note = el('p', 'det-note muted', 'Detektor: menunggu data…');
  det.append(detNodes.note);

  const actions = el('div', 'actions');
  const pause = el('button', 'btn small', 'Jeda');
  pause.type = 'button';
  const snap = el('a', 'btn small', 'Foto');
  const full = el('button', 'btn small', 'Layar penuh');
  full.type = 'button';
  const toggleDet = el('button', 'btn small', 'Sembunyikan deteksi');
  toggleDet.type = 'button';
  const resetDet = el('button', 'btn small', 'Reset hitungan');
  resetDet.type = 'button';
  actions.append(pause, snap, full, toggleDet, resetDet);

  root.append(head, view, stats, det, actions);
  grid.append(root);

  const tile = {
    id: d.id, root, chip, img, view, canvas, overlay, overlayTitle, overlayDetail, statNodes, pause, snap,
    detNodes, toggleDet, resetDet, showDet: true, det: null, detectorEnabled: d.detector !== false,
    streaming: false, paused: false, canStream: false, rev: 0, last: null,
  };
  toggleDet.addEventListener('click', () => {
    tile.showDet = !tile.showDet;
    toggleDet.textContent = tile.showDet ? 'Sembunyikan deteksi' : 'Tampilkan deteksi';
    drawDetections(tile);
  });
  resetDet.addEventListener('click', async () => {
    resetDet.disabled = true;
    try {
      const r = await fetch(`/api/detections/${encodeURIComponent(tile.id)}/reset`, { method: 'POST', headers: { 'x-csrf-token': csrf } });
      if (!r.ok) throw new Error(`status ${r.status}`);
      pollDetections(false);
    } catch (err) {
      tile.detNodes.note.textContent = `Reset gagal (${err.message})`;
    } finally {
      resetDet.disabled = false;
    }
  });
  new ResizeObserver(() => drawDetections(tile)).observe(view);

  img.addEventListener('load', () => {
    if (tile.streaming && img.currentSrc.includes('/stream/')) hideOverlay(tile);
    drawDetections(tile);
  });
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

// ---- deteksi kendaraan ----
const fmtCounts = (c) => (c ? CLASSES.map(([id, label]) => `${label} ${c[id] ?? 0}`).join(' · ') : '–');

function drawDetections(tile) {
  const { canvas, view, img } = tile;
  const w = view.clientWidth;
  const h = view.clientHeight;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const data = tile.det?.available ? tile.det.data : null;
  if (!tile.showDet || !tile.streaming || !data?.ready || !img.currentSrc.includes('/stream/')) return;
  const nw = img.naturalWidth;
  const nh = img.naturalHeight;
  if (!nw || !nh) return;
  // gambar memakai object-fit: contain, jadi petakan koordinat 0..1 ke area gambar yang tampil
  const scale = Math.min(w / nw, h / nh);
  const dw = nw * scale;
  const dh = nh * scale;
  const ox = (w - dw) / 2;
  const oy = (h - dh) / 2;

  if (data.line) {
    const [x0, y0, x1, y1] = data.line;
    ctx.save();
    ctx.setLineDash([8, 6]);
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(ox + x0 * dw, oy + y0 * dh);
    ctx.lineTo(ox + x1 * dw, oy + y1 * dh);
    ctx.stroke();
    ctx.restore();
  }

  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textBaseline = 'top';
  for (const d of data.detections ?? []) {
    const style = CLASS_STYLE[d.class] ?? { label: d.class, color: '#cccccc' };
    const [bx0, by0, bx1, by1] = d.box;
    const x = ox + bx0 * dw;
    const y = oy + by0 * dh;
    ctx.save();
    ctx.lineWidth = 2;
    ctx.strokeStyle = style.color;
    ctx.setLineDash(d.confirmed ? [] : [4, 3]); // putus-putus = belum terkonfirmasi (baru terlihat sekali)
    ctx.strokeRect(x, y, (bx1 - bx0) * dw, (by1 - by0) * dh);
    ctx.restore();
    const text = `${style.label} #${d.id} ${Math.round(d.conf * 100)}%`;
    const tw = ctx.measureText(text).width + 8;
    const ly = y >= 18 ? y - 18 : y;
    ctx.fillStyle = style.color;
    ctx.fillRect(x, ly, tw, 18);
    ctx.fillStyle = '#101216';
    ctx.fillText(text, x + 4, ly + 3);
  }
}

function renderDetection(tile) {
  const n = tile.detNodes;
  const d = tile.det;
  const data = d?.available ? d.data : null;
  tile.toggleDet.hidden = tile.resetDet.hidden = !tile.detectorEnabled;
  if (!tile.detectorEnabled) {
    tile.root.querySelector('.det').hidden = true;
    return;
  }
  n.now.textContent = data?.ready ? fmtCounts(data.counts) : '–';
  n.total.textContent = data?.ready ? fmtCounts(data.totals) : '–';
  n.lineNegRow.hidden = !data?.line;
  n.linePosRow.hidden = !data?.line;
  n.linePos.textContent = fmtCounts(data?.crossings?.positive);
  n.lineNeg.textContent = fmtCounts(data?.crossings?.negative);
  if (!d) n.note.textContent = 'Detektor: menunggu data…';
  else if (!d.available) n.note.textContent = `Detektor tidak tersedia: ${d.error ?? 'tidak diketahui'}`;
  else if (!data.ready) n.note.textContent = `Detektor belum siap: ${data.error ?? 'menunggu frame kamera'}`;
  else {
    const parts = [`${data.fps?.toFixed?.(1) ?? '–'} deteksi/dtk`, `inferensi ${data.inferMs ?? '–'} ms`];
    if (data.skipped) parts.push(`${data.skipped} dilewati (adegan diam)`);
    if (data.slowFactor > 1) parts.push(`melambat ×${data.slowFactor} karena suhu`);
    n.note.textContent = `Detektor: ${parts.join(' · ')}`;
  }
  drawDetections(tile);
}

let detTimer = null;
async function pollDetections(reschedule = true) {
  try {
    const r = await fetch('/api/detections', { cache: 'no-store' });
    if (r.status === 401) { location.href = '/login'; return; }
    if (!r.ok) throw new Error(`status ${r.status}`);
    const { detections } = await r.json();
    for (const d of detections) {
      const tile = tiles.get(d.id);
      if (!tile) continue;
      tile.det = d;
      renderDetection(tile);
    }
  } catch {
    for (const tile of tiles.values()) { tile.det = null; renderDetection(tile); }
  } finally {
    if (reschedule) {
      clearTimeout(detTimer);
      detTimer = setTimeout(pollDetections, tabHidden || allPaused ? 3000 : DET_POLL_MS);
    }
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
  pollDetections();
}
