// 终点补证册预审（独立 /intake 页，纯原生 ES 模块，无构建依赖）。
// 与 src/intake/racepack.ts 同一套约束：
//  - 只读 4 字节目录长度 + 目录 JSON；帧按 offset/length 用 File.slice 范围读取，绝不整册读入；
//  - ByteLedger 记录同时驻留/峰值/累计读取字节，预算 600 KiB；
//  - epoch/viewSeq 代际令牌 + 串行关键段：换册/改点后迟到的旧结果一律丢弃；
//  - 每帧 SHA-256 比对登记值；不符即坏帧提示，仅该帧不成候选，不影响其他帧；
//  - “回查原凭证”只展示随包 signed-front/side.png（即已签 R1 的正面/侧面第 8 帧），不做任何改写。
const BUDGET = 600 * 1024;
const $ = id => document.getElementById(id);
const canvas = $('intake-canvas');
const ctx = canvas.getContext('2d');
const decoder = new TextDecoder();

const ledger = { resident: 0, peak: 0, read: 0, calls: 0, maxChunk: 0, overBudget: 0 };
function acquire(bytes) {
  ledger.resident += bytes;
  ledger.read += bytes;
  ledger.calls += 1;
  ledger.maxChunk = Math.max(ledger.maxChunk, bytes);
  ledger.peak = Math.max(ledger.peak, ledger.resident);
  if (ledger.resident > BUDGET) ledger.overBudget += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    ledger.resident -= bytes;
    renderMeter();
  };
}
function snapshot() {
  return { ...ledger, budget: BUDGET };
}
window.intakeState = () => snapshot();
window.__intakeLastResult = null;
function markResult(m) { window.__intakeLastResult = m; }

let epoch = 0;
let viewSeq = 0;
let current = null; // {name,size,edition,camera,dir,dataStart,loadId}
let loadSeq = 0;
let chain = Promise.resolve();
const candidates = new Map(); // key -> candidate
const frameVerify = {}; // key edition:camera:frame -> 'ok'|'bad'

function cameraLabel(cam) {
  return cam === 'front' ? '正面机位 front（红标）' : cam === 'side' ? '侧面机位 side（蓝标）' : `机位 ${cam}`;
}
function shortDigest(d) { return d.length > 16 ? d.slice(0, 16) + '…' : d; }
function kiB(n) { return (n / 1024).toFixed(1) + ' KiB'; }

function renderMeter() {
  const el = $('intake-meter');
  el.dataset.resident = ledger.resident;
  el.dataset.peak = ledger.peak;
  el.dataset.read = ledger.read;
  el.dataset.calls = ledger.calls;
  el.classList.toggle('over', ledger.peak > BUDGET || ledger.overBudget > 0);
  el.textContent =
    `原件已读字节驻留 ${ledger.resident} B ｜ 峰值 ${ledger.peak} B / 预算 ${BUDGET} B（600 KiB）｜ ` +
    `累计重读 ${ledger.read} B · ${ledger.calls} 次 ｜ 单块最大 ${ledger.maxChunk} B` +
    (ledger.overBudget ? ` ｜ ⚠ 越界 ${ledger.overBudget} 次` : '');
}
setInterval(renderMeter, 100);

function setStatus(tone, text) {
  const el = $('status');
  el.dataset.tone = tone;
  el.className = tone;
  el.textContent = text;
}
function paintPlaceholder(lines, color = '#9fb4cc') {
  ctx.fillStyle = '#16263b';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = color;
  ctx.font = 'bold 24px system-ui, sans-serif';
  lines.forEach((line, i) => ctx.fillText(line, canvas.width / 2, canvas.height / 2 + (i - (lines.length - 1) / 2) * 32));
  ctx.textAlign = 'start';
  ctx.textBaseline = 'alphabetic';
}

async function sha256Hex(buf) {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

async function openFile(file) {
  const myEpoch = ++epoch;
  viewSeq += 1;
  setStatus('loading', `正在读取 ${file.name} 目录（仅前几 KB，不整册载入）…`);
  paintPlaceholder(['正在读取册目录…', file.name]);
  markResult({ at: Date.now(), frame: null, edition: null, status: 'loading', ms: 0 });

  const headBuf = await file.slice(0, 4).arrayBuffer();
  const relHead = acquire(headBuf.byteLength);
  const headerSize = new DataView(headBuf).getUint32(0);
  relHead();
  if (!Number.isInteger(headerSize) || headerSize <= 0 || 4 + headerSize > file.size) throw new Error('目录长度字段非法');

  const headerBuf = await file.slice(4, 4 + headerSize).arrayBuffer();
  const relHeader = acquire(headerBuf.byteLength);
  let dir;
  try {
    dir = JSON.parse(decoder.decode(headerBuf));
    if (!dir || !Array.isArray(dir.items) || typeof dir.edition !== 'string' || typeof dir.camera !== 'string') {
      throw new Error('目录缺少 edition/camera/items');
    }
    for (const it of dir.items) {
      if (!Number.isInteger(it.frame) || !Number.isInteger(it.offset) || !Number.isInteger(it.length) || typeof it.digest !== 'string') {
        throw new Error(`目录帧 ${it.frame} 字段不完整`);
      }
      const end = 4 + headerSize + it.offset + it.length;
      if (it.length <= 0 || end > file.size) throw new Error(`帧 ${it.frame} 区间越界`);
      it.digest = it.digest.toLowerCase();
    }
  } finally {
    relHeader();
  }
  if (myEpoch !== epoch) throw new Error('已切换到更新的补证册');

  current = { loadId: ++loadSeq, file, name: file.name, size: file.size, edition: dir.edition, camera: dir.camera, dir, dataStart: 4 + headerSize };
  $('album').textContent = `册号 ${dir.edition} ｜ 机位 ${cameraLabel(dir.camera)} ｜ ${dir.items.length} 帧 ｜ 文件 ${file.name} ｜ ${kiB(file.size)}`;
  $('frame-input').max = String(dir.items.length - 1);
  $('frame-input').value = '45';
  document.querySelectorAll('[data-frame]').forEach(b => { b.disabled = false; });
  $('jump').disabled = false;
  $('grid-wrap').hidden = false;
  buildGrid(dir);
  renderCandidates();
  paintPlaceholder([`${dir.edition} · ${dir.camera}`, `共 ${dir.items.length} 帧，请点帧`]);
  setStatus('idle', `已载入 ${dir.edition}（${cameraLabel(dir.camera)}）：${dir.items.length} 帧，文件名同为 ${file.name}。先点第 45 帧做远跳。`);
  markResult({ at: Date.now(), frame: null, edition: dir.edition, status: 'ok', ms: 0, detail: 'album-loaded' });
  renderMeter();
}

function buildGrid(dir) {
  const grid = $('frame-grid');
  grid.innerHTML = '';
  for (const it of dir.items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = String(it.frame);
    b.dataset.intakeFrame = String(it.frame);
    b.title = `${dir.edition} 第 ${it.frame} 帧`;
    b.addEventListener('click', () => viewFrame(it.frame));
    grid.appendChild(b);
  }
}

function renderCandidates() {
  const list = $('candidate-list');
  if (candidates.size === 0) {
    list.innerHTML = '<li>尚无核验通过的候选帧。</li>';
    return;
  }
  list.innerHTML = '';
  for (const c of candidates.values()) {
    const li = document.createElement('li');
    const badge = document.createElement('span');
    badge.className = `badge cam-${c.camera === 'front' ? 'front' : 'side'}`;
    badge.textContent = `${c.edition} · ${cameraLabel(c.camera)}`;
    const strong = document.createElement('strong');
    strong.textContent = `比赛帧 ${c.frame}`;
    const code = document.createElement('code');
    code.textContent = `SHA-256 ${shortDigest(c.digest)}`;
    li.append(badge, strong, code);
    list.appendChild(li);
  }
}

function markFrameButton(frame, state) {
  const key = current ? `${current.edition}:${current.camera}:${frame}` : '';
  if (key) frameVerify[key] = state;
  document.querySelectorAll(`[data-frame="${frame}"]`).forEach(b => {
    b.classList.toggle('frame-ok', state === 'ok');
    b.classList.toggle('frame-bad', state === 'bad');
    if (b.id === `frame-${frame}`) b.textContent = `第 ${frame} 帧${state === 'bad' ? '（坏帧）' : state === 'ok' ? ' ✓' : ''}`;
  });
  document.querySelectorAll(`[data-intake-frame="${frame}"]`).forEach(b => {
    b.classList.toggle('frame-ok', state === 'ok');
    b.classList.toggle('frame-bad', state === 'bad');
  });
}

function viewFrame(frame) {
  if (!current) { setStatus('error', '请先选择补证册文件。'); return; }
  const myView = ++viewSeq;
  const myEpoch = epoch;
  const handle = current;
  markFrameButton(frame, '');
  setStatus('loading', `正在按目录偏移范围读取第 ${frame} 帧（约 130 KiB）并校验 SHA-256…`);
  $('intake-bad').hidden = true;
  const t0 = performance.now();

  const job = chain.then(async () => {
    const stale = () => myView !== viewSeq || myEpoch !== epoch;
    const item = handle.dir.items.find(i => i.frame === frame);
    if (!item) return { kind: 'missing', frame };
    if (stale()) return { kind: 'stale' };
    let held = null;
    try {
      const begin = handle.dataStart + item.offset;
      const buf = await handle.file.slice(begin, begin + item.length).arrayBuffer();
      const release = acquire(buf.byteLength);
      held = release;
      if (stale()) return { kind: 'stale' };
      const actual = await sha256Hex(buf);
      if (stale()) return { kind: 'stale' };
      if (actual !== item.digest) {
        return { kind: 'bad-digest', frame, expected: item.digest, actual, edition: handle.edition, camera: handle.camera };
      }
      const blob = new Blob([buf], { type: 'image/png' });
      const bitmap = await createImageBitmap(blob);
      try {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      } finally {
        bitmap.close();
      }
      if (stale()) return { kind: 'stale' };
      return { kind: 'ok', frame, digest: item.digest, edition: handle.edition, camera: handle.camera };
    } catch (err) {
      return { kind: 'error', message: String(err && err.message ? err.message : err), frame };
    } finally {
      if (held) held();
    }
  });
  chain = job.then(() => undefined, () => undefined);

  return job.then(outcome => {
    const ms = performance.now() - t0;
    if (outcome.kind === 'stale') return; // 被更新操作取代：迟到画面不得落地
    if (outcome.kind === 'ok') {
      canvas.dataset.status = 'ok';
      canvas.dataset.frame = String(frame);
      markFrameButton(frame, 'ok');
      const key = `${outcome.edition}:${outcome.camera}:${frame}`;
      candidates.set(key, { key, edition: outcome.edition, camera: outcome.camera, frame, digest: outcome.digest });
      renderCandidates();
      setStatus('ok', `${outcome.edition} · ${cameraLabel(outcome.camera)} · 第 ${frame} 帧：SHA-256 一致，实际照片可核验，已列入补证候选（点选→呈现 ${ms.toFixed(0)} ms）。`);
      markResult({ at: Date.now(), frame, edition: outcome.edition, status: 'ok', ms, detail: outcome.digest });
    } else if (outcome.kind === 'bad-digest') {
      canvas.dataset.status = 'bad';
      canvas.dataset.frame = String(frame);
      paintPlaceholder([`第 ${frame} 帧`, '校验未通过 · 不可核验'], '#ff8a80');
      markFrameButton(frame, 'bad');
      const detail = `${outcome.edition} 册（${cameraLabel(outcome.camera)}）第 ${frame} 帧：登记校验值 ${outcome.expected} 与原件实际 SHA-256 ${outcome.actual} 不符。该帧不能作为补证候选；坏帧只影响它自己。`;
      const bad = $('intake-bad');
      bad.textContent = `坏帧 / 不能核验：${detail}`;
      bad.hidden = false;
      setStatus('bad', `${outcome.edition} · 第 ${frame} 帧不能核验：内容与登记校验值不符（坏帧提示，仅影响本帧；点选→结果 ${ms.toFixed(0)} ms）。`);
      markResult({ at: Date.now(), frame, edition: outcome.edition, status: 'bad-digest', ms, detail });
    } else if (outcome.kind === 'missing') {
      setStatus('error', `当前册目录中没有第 ${outcome.frame} 帧。`);
      markResult({ at: Date.now(), frame: outcome.frame, edition: current?.edition ?? null, status: 'missing', ms });
    } else {
      paintPlaceholder(['读取/核验失败', String(outcome.message).slice(0, 24)], '#ff8a80');
      setStatus('error', `第 ${frame} 帧核验出错：${outcome.message}`);
      markResult({ at: Date.now(), frame, edition: current?.edition ?? null, status: 'error', ms, detail: outcome.message });
    }
    renderMeter();
  });
}

$('file').addEventListener('change', async event => {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  try {
    await openFile(file);
  } catch (err) {
    setStatus('error', `补证册打开失败：${err && err.message ? err.message : String(err)}`);
    markResult({ at: Date.now(), frame: null, edition: null, status: 'error', ms: 0, detail: String(err) });
  }
});

document.querySelectorAll('[data-frame]').forEach(btn => {
  btn.addEventListener('click', () => viewFrame(Number(btn.dataset.frame)));
});
$('jump').addEventListener('click', () => {
  const f = Number.parseInt($('frame-input').value, 10);
  if (Number.isInteger(f)) viewFrame(f);
});
$('frame-input').addEventListener('keydown', e => {
  if (e.key === 'Enter') $('jump').click();
});

// 旧凭证回查：展示随包两张已签画面（R1 正面/侧面第 8 帧，即两册第 8 帧原件）。
$('old').addEventListener('click', () => {
  $('prior').textContent = '原判线凭证 · 已签 R1 · 正面/侧面 8（画面为签发时实际像素，预审未改写）';
  $('proof').hidden = false;
});

renderMeter();
paintPlaceholder(['选择补证册', 'E1/E2 finish.racepack']);
