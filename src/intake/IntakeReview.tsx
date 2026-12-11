import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  INTAKE_BUDGET_BYTES,
  IntakeSession,
  cameraLabel,
  digestPrefix,
  type AlbumInfo,
  type FrameOutcome,
  type LedgerSnapshot,
} from './racepack';

// 暴露给验收脚本的页面侧钩子（与题给 /intake 样例的 window.intakeState 同名同义）：
// resident/peak/read/calls 均为“补证原件已读字节”的真实记账。
export interface IntakeLastMarker {
  at: number;
  frame: number | null;
  edition: string | null;
  status: 'ok' | 'bad-digest' | 'error' | 'missing' | 'stale' | 'loading';
  ms: number;
  coreMs?: number;
  detail?: string;
}

declare global {
  interface Window {
    intakeState?: () => LedgerSnapshot;
    __intakeSession?: IntakeSession;
    __intakeLastResult?: IntakeLastMarker;
  }
}

type Tone = 'idle' | 'loading' | 'ok' | 'bad' | 'error';

interface StatusLine {
  tone: Tone;
  text: string;
}

interface Candidate {
  key: string; // edition:camera:frame，跨重选去重
  loadId: number;
  edition: string;
  camera: string;
  frame: number;
  digest: string;
}

const NEIGHBOR_FRAMES = [45, 46, 47];

function paintPlaceholder(canvas: HTMLCanvasElement | null, lines: string[], color = '#9fb4cc'): void {
  const ctx = canvas?.getContext('2d');
  if (!canvas || !ctx) return;
  ctx.fillStyle = '#16263b';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = color;
  ctx.font = 'bold 26px system-ui, sans-serif';
  lines.forEach((line, i) => ctx.fillText(line, canvas.width / 2, canvas.height / 2 + (i - (lines.length - 1) / 2) * 34));
  ctx.textAlign = 'start';
  ctx.textBaseline = 'alphabetic';
}

function formatKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export function IntakeReview({ onOpenOldReceipt }: { onOpenOldReceipt?: () => void }) {
  const sessionRef = useRef<IntakeSession | null>(null);
  if (sessionRef.current === null) sessionRef.current = new IntakeSession();
  const session = sessionRef.current;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // UI 代际令牌：每次选册/点帧自增，过期异步结果一律不落地到 React 状态。
  const uiToken = useRef(0);

  const [album, setAlbum] = useState<AlbumInfo | null>(null);
  const [status, setStatus] = useState<StatusLine>({
    tone: 'idle',
    text: '尚未选择补证册：点“选择补证册”选取外场送来的 finish.racepack（E1/E2 文件名相同）。',
  });
  const [badDetail, setBadDetail] = useState<string | null>(null);
  const [activeFrame, setActiveFrame] = useState<number | null>(null);
  const [activeStatus, setActiveStatus] = useState<'ok' | 'bad' | 'loading' | null>(null);
  const [frameVerify, setFrameVerify] = useState<Record<string, 'ok' | 'bad'>>({});
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [meter, setMeter] = useState<LedgerSnapshot>(() => session.ledger.snapshot());
  const [jumpValue, setJumpValue] = useState('45');

  // 注册验收钩子 + 驻留字节实时刷新。
  useEffect(() => {
    window.intakeState = () => session.ledger.snapshot();
    window.__intakeSession = session;
    const timer = window.setInterval(() => setMeter(session.ledger.snapshot()), 100);
    return () => {
      window.clearInterval(timer);
      if (window.intakeState) delete window.intakeState;
      if (window.__intakeSession === session) delete window.__intakeSession;
    };
  }, [session]);

  function markResult(marker: IntakeLastMarker): void {
    window.__intakeLastResult = marker;
  }

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    if (!file) return;
    const token = ++uiToken.current;
    setBadDetail(null);
    setActiveFrame(null);
    setActiveStatus(null);
    setAlbum(null);
    paintPlaceholder(canvasRef.current, ['正在读取册目录…', file.name], '#cdd9e8');
    setStatus({ tone: 'loading', text: `正在读取 ${file.name} 的目录（仅读前几 KB，不整册载入）…` });
    markResult({ at: Date.now(), frame: null, edition: null, status: 'loading', ms: 0, detail: file.name });

    try {
      const info = await session.loadFile(file);
      if (token !== uiToken.current) return; // 期间又选了更新的册
      setAlbum(info);
      setJumpValue(String(NEIGHBOR_FRAMES[0]));
      paintPlaceholder(canvasRef.current, [`${info.edition} · ${info.camera}`, `共 ${info.frameCount} 帧，请点帧`]);
      setStatus({
        tone: 'idle',
        text: `已载入 ${info.edition}（${cameraLabel(info.camera)}）：${info.frameCount} 个独立帧编号，文件名同为 ${info.name}、册大小 ${formatKiB(info.size)}。先点距开头较远的第 45 帧做远跳。`,
      });
      markResult({ at: Date.now(), frame: null, edition: info.edition, status: 'ok', ms: 0, detail: 'album-loaded' });
    } catch (err) {
      if (token !== uiToken.current) return;
      const message = err instanceof Error ? err.message : String(err);
      paintPlaceholder(canvasRef.current, ['补证册打开失败', ''], '#ff8a80');
      setStatus({ tone: 'error', text: `补证册打开失败：${message}` });
      markResult({ at: Date.now(), frame: null, edition: null, status: 'error', ms: 0, detail: message });
    } finally {
      setMeter(session.ledger.snapshot());
    }
  }

  function applyOk(outcome: Extract<FrameOutcome, { kind: 'ok' }>, ms: number): void {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (canvas && ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(outcome.canvas, 0, 0, canvas.width, canvas.height);
      canvas.dataset.status = 'ok';
      canvas.dataset.frame = String(outcome.frame);
    }
    setActiveStatus('ok');
    const key = `${outcome.edition}:${outcome.camera}:${outcome.frame}`;
    setFrameVerify(prev => ({ ...prev, [key]: 'ok' }));
    setCandidates(prev =>
      prev.some(c => c.key === key)
        ? prev
        : [{ key, loadId: outcome.loadId, edition: outcome.edition, camera: outcome.camera, frame: outcome.frame, digest: outcome.digest }, ...prev],
    );
    setBadDetail(null);
    setStatus({
      tone: 'ok',
      text: `${outcome.edition} · ${cameraLabel(outcome.camera)} · 第 ${outcome.frame} 帧：原件 SHA-256 与登记值一致，实际照片可核验，已成为补证候选（点选→呈现 ${ms.toFixed(0)} ms，其中读取+摘要+解码 ${outcome.coreMs.toFixed(1)} ms）。`,
    });
    markResult({
      at: Date.now(),
      frame: outcome.frame,
      edition: outcome.edition,
      status: 'ok',
      ms,
      coreMs: outcome.coreMs,
      detail: outcome.digest,
    });
  }

  function applyBad(outcome: Extract<FrameOutcome, { kind: 'bad-digest' }>, ms: number): void {
    paintPlaceholder(canvasRef.current, [`第 ${outcome.frame} 帧`, '校验未通过 · 不可核验'], '#ff8a80');
    const canvas = canvasRef.current;
    if (canvas) {
      canvas.dataset.status = 'bad';
      canvas.dataset.frame = String(outcome.frame);
    }
    setActiveStatus('bad');
    const key = `${outcome.edition}:${outcome.camera}:${outcome.frame}`;
    setFrameVerify(prev => ({ ...prev, [key]: 'bad' }));
    const detail =
      `${outcome.edition} 册（${cameraLabel(outcome.camera)}）第 ${outcome.frame} 帧：登记校验值 ${outcome.expected} ` +
      `与该帧原始 PNG 的实际 SHA-256 ${outcome.actual} 不符。该帧不能作为补证候选；坏帧只影响它自己，同册其他帧仍可正常核验。`;
    setBadDetail(detail);
    setStatus({
      tone: 'bad',
      text: `${outcome.edition} · 第 ${outcome.frame} 帧不能核验：画面内容与登记校验值不符（坏帧提示，仅影响本帧；点选→结果 ${ms.toFixed(0)} ms）。`,
    });
    markResult({ at: Date.now(), frame: outcome.frame, edition: outcome.edition, status: 'bad-digest', ms, detail });
  }

  async function handleFrame(frame: number): Promise<void> {
    if (!album) {
      setStatus({ tone: 'error', text: '请先选择补证册文件，再点帧核对。' });
      return;
    }
    const token = ++uiToken.current;
    setActiveFrame(frame);
    setActiveStatus('loading');
    setBadDetail(null);
    setStatus({ tone: 'loading', text: `正在按目录偏移范围读取第 ${frame} 帧（约 130 KiB）并校验 SHA-256…` });
    const started = performance.now();
    let outcome: FrameOutcome;
    try {
      outcome = await session.viewFrame(frame);
    } catch (err) {
      outcome = { kind: 'error', message: err instanceof Error ? err.message : String(err) };
    }
    const ms = performance.now() - started;
    // 被更新的选册/点帧取代：本结果（会话侧也已判 stale）不得落地。
    if (token !== uiToken.current || outcome.kind === 'stale') return;

    switch (outcome.kind) {
      case 'ok':
        applyOk(outcome, ms);
        break;
      case 'bad-digest':
        applyBad(outcome, ms);
        break;
      case 'missing':
        setActiveStatus(null);
        setStatus({ tone: 'error', text: `当前册目录中没有第 ${outcome.frame} 帧。` });
        markResult({ at: Date.now(), frame: outcome.frame, edition: album.edition, status: 'missing', ms });
        break;
      case 'error':
        setActiveStatus(null);
        paintPlaceholder(canvasRef.current, ['读取/核验失败', outcome.message.slice(0, 24)], '#ff8a80');
        setStatus({ tone: 'error', text: `第 ${frame} 帧核验出错：${outcome.message}` });
        markResult({ at: Date.now(), frame, edition: album.edition, status: 'error', ms, detail: outcome.message });
        break;
    }
    setMeter(session.ledger.snapshot());
  }

  function handleJump(): void {
    const frame = Number.parseInt(jumpValue, 10);
    if (Number.isInteger(frame)) void handleFrame(frame);
  }

  const meterOver = meter.peak > INTAKE_BUDGET_BYTES || meter.overBudget > 0;

  return (
    <section id="intake" className="intake-section" aria-label="本地补证册预审">
      <h2>
        本地补证册预审
        <small> 本机选文件 · 按偏移范围读取 · 逐帧 SHA-256 核验 · 不上传、不改写已签凭证</small>
      </h2>

      <div className="intake-toolbar">
        <label className="intake-file-label" htmlFor="file">
          选择补证册（.racepack，E1/E2 文件名相同）
          <input id="file" type="file" accept=".racepack" onChange={e => void handleFileChange(e)} />
        </label>
        <output id="album" className="intake-album" aria-live="polite">
          {album
            ? `册号 ${album.edition} ｜ 机位 ${cameraLabel(album.camera)} ｜ ${album.frameCount} 帧 ｜ 文件 ${album.name} ｜ ${formatKiB(album.size)}`
            : '未选择补证册'}
        </output>
        <button type="button" id="intake-old" onClick={onOpenOldReceipt} disabled={!onOpenOldReceipt}>
          回查已签判线凭证
        </button>
      </div>

      <div
        id="intake-meter"
        className={`intake-meter${meterOver ? ' over' : ''}`}
        data-resident={meter.resident}
        data-peak={meter.peak}
        data-read={meter.read}
        data-calls={meter.calls}
        data-max-chunk={meter.maxChunk}
        data-over-budget={meter.overBudget}
        aria-label="补证原件字节记账"
      >
        原件已读字节驻留 <strong>{meter.resident} B</strong> ｜ 峰值 <strong data-testid="intake-peak">{meter.peak} B</strong> / 预算 {INTAKE_BUDGET_BYTES} B（600 KiB）｜ 累计重读 {meter.read} B · {meter.calls} 次 ｜ 单块最大 {meter.maxChunk} B
        {meterOver && <span className="meter-warn"> ⚠ 超出 600 KiB 预算</span>}
      </div>

      <div className="intake-framebar">
        <span className="intake-framebar-label">邻近三帧反复核对：</span>
        {NEIGHBOR_FRAMES.map(frame => {
          const key = album ? `${album.edition}:${album.camera}:${frame}` : '';
          const verify = key ? frameVerify[key] : undefined;
          return (
            <button
              key={frame}
              type="button"
              id={`intake-frame-${frame}`}
              data-frame={frame}
              data-verify={verify ?? ''}
              className={[
                'intake-frame-btn',
                activeFrame === frame && activeStatus === 'ok' ? 'current' : '',
                verify === 'bad' ? 'frame-bad' : '',
                verify === 'ok' ? 'frame-ok' : '',
              ].join(' ')}
              disabled={!album}
              onClick={() => void handleFrame(frame)}
            >
              第 {frame} 帧{verify === 'bad' ? '（坏帧）' : verify === 'ok' ? ' ✓' : ''}
            </button>
          );
        })}
        <label className="intake-jump" htmlFor="intake-frame-input">
          远跳帧号
          <input
            id="intake-frame-input"
            type="number"
            min={0}
            max={album ? album.frameCount - 1 : 47}
            value={jumpValue}
            onChange={e => setJumpValue(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') handleJump();
            }}
          />
          <button type="button" id="intake-jump" disabled={!album} onClick={handleJump}>
            直达该帧
          </button>
        </label>
      </div>

      {album && (
        <div className="intake-grid-wrap">
          <span className="intake-framebar-label">本册全部独立帧编号（点选即按偏移重读该帧）：</span>
          <div className="intake-grid" role="group" aria-label="全部帧">
            {album.frames.map(frame => {
              const key = `${album.edition}:${album.camera}:${frame}`;
              const verify = frameVerify[key];
              return (
                <button
                  key={frame}
                  type="button"
                  data-intake-frame={frame}
                  data-verify={verify ?? ''}
                  className={[
                    'intake-grid-btn',
                    activeFrame === frame ? 'current' : '',
                    verify === 'bad' ? 'frame-bad' : '',
                    verify === 'ok' ? 'frame-ok' : '',
                  ].join(' ')}
                  onClick={() => void handleFrame(frame)}
                  title={`${album.edition} 第 ${frame} 帧`}
                >
                  {frame}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="intake-view">
        <canvas ref={canvasRef} id="intake-canvas" width={320} height={180} aria-label="补证册当前帧实际照片" />
        <div className="intake-resultcol">
          <p id="status" role="status" aria-live="polite" data-tone={status.tone} className={`intake-status tone-${status.tone}`}>
            {status.text}
          </p>
          {badDetail && (
            <p id="intake-bad" role="alert" className="intake-bad-detail">
              <strong>坏帧 / 不能核验：</strong>
              {badDetail}
            </p>
          )}
          <p className="intake-hint">
            判定规则：仅当该帧 PNG 字节的 SHA-256 与目录登记值一致、且能解码出实际照片时，才列为补证候选；
            校验不符只标记该帧。预审全程在本机浏览器完成，不写入 localStorage 中的已签凭证。
          </p>
        </div>
      </div>

      <div id="intake-candidates" className="intake-candidates">
        <h3>补证候选（{candidates.length}）<small> 仅收录核验通过的帧，按册号/机位/帧号区分</small></h3>
        {candidates.length === 0 ? (
          <p className="intake-empty">尚无核验通过的候选帧。</p>
        ) : (
          <ul>
            {candidates.map(c => (
              <li key={c.key} data-candidate-key={c.key}>
                <span className={`candidate-badge cam-${c.camera}`}>{c.edition} · {cameraLabel(c.camera)}</span>
                <strong>比赛帧 {c.frame}</strong>
                <code title={c.digest}>SHA-256 {digestPrefix(c.digest)}</code>
                <button
                  type="button"
                  disabled={!album || c.loadId !== album.loadId}
                  title={c.loadId === album?.loadId ? '按目录偏移重新读取该帧原件' : '该候选属于另一册；请重新选择对应文件后再查看'}
                  onClick={() => void handleFrame(c.frame)}
                >
                  重新查看
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
