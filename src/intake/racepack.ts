// 本地补证册（.racepack）按需读取、逐帧核验与代际隔离核心。
//
// 册格式（见题给复现说明）：
//   前 4 字节        大端 uint32：UTF-8 JSON 目录的字节数 H
//   接下来 H 字节    UTF-8 JSON 目录：{ edition, camera, items: [...] }
//   目录之后         依次排列各帧原始 PNG
// item.offset 相对于“目录之后的第一字节”（即文件偏移 4 + H）；
// item.length 为该帧 PNG 的字节数；item.digest 为该 PNG 字节的 SHA-256 十六进制。
//
// 对旧席位“整册 arrayBuffer 读入 + 换册后迟到画面顶进当前栏”两个缺陷的修复：
// 1. 绝不整册读取：先读 4 字节目录长度，再只读目录；每一帧只用 File.slice 按
//    offset/length 做范围读取（单帧约 132 KiB），核验/解码完成立即释放字节缓冲。
// 2. 所有经本模块持有的“原件已读字节”都计入 ByteLedger（resident/peak/read/calls），
//    同一场预审（含换册、在途请求）的同时驻留峰值硬约束在 600 KiB 预算内。
// 3. 选册代际 epoch 与点帧序号 viewSeq 双重令牌：换册或改点后，迟到的旧结果一律判
//    stale 丢弃，绝不写入当前画面或补证候选栏。
// 4. 帧关键段（取字节→摘要→解码）经一条串行链执行，保证同一时刻最多只有一帧的
//    原件字节处于物化状态，突发连点也不会叠加多份帧缓冲。

export const INTAKE_BUDGET_BYTES = 600 * 1024; // 600 KiB

export interface RacepackItem {
  frame: number; // 比赛帧编号（独立帧编号，从 0 起）
  offset: number; // 相对目录后第一字节的偏移
  length: number; // 原始 PNG 字节数
  digest: string; // 登记的 SHA-256（小写十六进制）
}

export interface RacepackDir {
  edition: string; // 册号，如 E1 / E2（两册文件名相同，靠册号/机位区分）
  camera: string; // 机位，如 front / side
  items: RacepackItem[];
}

export interface AlbumHandle {
  loadId: number;
  file: File;
  name: string;
  size: number;
  dir: RacepackDir;
  dataStart: number; // 目录之后第一字节的文件绝对偏移 = 4 + headerBytes
  headerBytes: number;
}

export interface AlbumInfo {
  loadId: number;
  name: string;
  size: number;
  edition: string;
  camera: string;
  frameCount: number;
  frames: number[];
}

export interface LedgerSnapshot {
  /** 当前仍被本模块持有的原件已读字节数 */
  resident: number;
  /** 整场预审 resident 的最大值（含在途、切册资料） */
  peak: number;
  /** 累计读取的原件字节数（每次范围读取都计入，邻近回看会重复计） */
  read: number;
  /** 累计读取次数 */
  calls: number;
  /** 单次读取的最大字节数 */
  maxChunk: number;
  budget: number;
  /** 因记账导致峰值越过预算的次数（正常实现应为 0） */
  overBudget: number;
}

/** 原件字节记账器：所有 File 读取字节都经过 acquire/release。 */
export class ByteLedger {
  resident = 0;
  peak = 0;
  read = 0;
  calls = 0;
  maxChunk = 0;
  overBudget = 0;

  /** 登记一块已读字节并返回释放函数；字节在释放前计入 resident。 */
  acquire(bytes: number): () => void {
    this.resident += bytes;
    this.read += bytes;
    this.calls += 1;
    if (bytes > this.maxChunk) this.maxChunk = bytes;
    if (this.resident > this.peak) this.peak = this.resident;
    if (this.resident > INTAKE_BUDGET_BYTES) this.overBudget += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.resident -= bytes;
    };
  }

  snapshot(): LedgerSnapshot {
    return {
      resident: this.resident,
      peak: this.peak,
      read: this.read,
      calls: this.calls,
      maxChunk: this.maxChunk,
      budget: INTAKE_BUDGET_BYTES,
      overBudget: this.overBudget,
    };
  }
}

export function cameraLabel(camera: string): string {
  if (camera === 'front') return '正面机位 front（红标）';
  if (camera === 'side') return '侧面机位 side（蓝标）';
  return `机位 ${camera}`;
}

export function digestPrefix(digest: string): string {
  return digest.length > 16 ? `${digest.slice(0, 16)}…` : digest;
}

async function sha256Hex(bytes: BufferSource): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error('当前环境不支持 crypto.subtle（需通过 127.0.0.1/localhost 或 HTTPS 访问）');
  }
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

/** 只读取并解析目录（4 字节长度 + 目录 JSON），不触碰任何帧 PNG。 */
export async function readRacepackHeader(file: File, ledger: ByteLedger): Promise<{ dir: RacepackDir; dataStart: number; headerBytes: number }> {
  // 第一次只读前 4 字节拿到目录长度。
  const headBuf = await file.slice(0, 4).arrayBuffer();
  const releaseHead = ledger.acquire(headBuf.byteLength);
  let headerSize: number;
  try {
    if (headBuf.byteLength < 4) throw new Error('文件过小，不是有效的 .racepack');
    headerSize = new DataView(headBuf).getUint32(0);
  } finally {
    releaseHead();
  }
  if (!Number.isInteger(headerSize) || headerSize <= 0 || 4 + headerSize > file.size) {
    throw new Error(`目录长度字段非法（${headerSize}）`);
  }

  // 第二次只读目录区间。
  const headerBuf = await file.slice(4, 4 + headerSize).arrayBuffer();
  const releaseHeader = ledger.acquire(headerBuf.byteLength);
  let dir: RacepackDir;
  try {
    const text = new TextDecoder('utf-8', { fatal: false }).decode(headerBuf);
    const parsed = JSON.parse(text) as Partial<RacepackDir>;
    if (!parsed || !Array.isArray(parsed.items) || typeof parsed.edition !== 'string' || typeof parsed.camera !== 'string') {
      throw new Error('目录 JSON 缺少 edition/camera/items');
    }
    const items: RacepackItem[] = parsed.items.map((it, i) => {
      if (
        !it ||
        !Number.isInteger(it.frame) ||
        !Number.isInteger(it.offset) ||
        !Number.isInteger(it.length) ||
        typeof it.digest !== 'string'
      ) {
        throw new Error(`目录第 ${i} 项字段不完整`);
      }
      return { frame: it.frame, offset: it.offset, length: it.length, digest: it.digest.toLowerCase() };
    });
    // 基本一致性校验：每个帧区间必须落在文件内，且长度为正。
    for (const it of items) {
      const end = 4 + headerSize + it.offset + it.length;
      if (it.length <= 0 || end > file.size) throw new Error(`帧 ${it.frame} 的区间超出文件范围`);
    }
    dir = { edition: parsed.edition, camera: parsed.camera, items };
  } finally {
    releaseHeader();
  }
  return { dir, dataStart: 4 + headerSize, headerBytes: headerSize };
}

/** 读取某一帧的原始 PNG 字节（范围读取），返回字节缓冲与对应的记账释放函数。 */
async function readFrameBytes(
  handle: AlbumHandle,
  item: RacepackItem,
  ledger: ByteLedger,
): Promise<{ buf: ArrayBuffer; release: () => void }> {
  const begin = handle.dataStart + item.offset;
  const buf = await handle.file.slice(begin, begin + item.length).arrayBuffer();
  const release = ledger.acquire(buf.byteLength);
  return { buf, release };
}

/** 把已核验的 PNG 字节解码到 320×180 canvas（册内画面均为该尺寸）。 */
async function pngBytesToCanvas(bytes: ArrayBuffer): Promise<HTMLCanvasElement> {
  const blob = new Blob([bytes], { type: 'image/png' });
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 180;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法创建 2D 画布');
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    bitmap.close();
  }
}

export type FrameOutcome =
  | {
      kind: 'ok';
      loadId: number;
      edition: string;
      camera: string;
      frame: number;
      digest: string;
      actualDigest: string;
      canvas: HTMLCanvasElement;
      coreMs: number;
    }
  | {
      kind: 'bad-digest';
      loadId: number;
      edition: string;
      camera: string;
      frame: number;
      expected: string;
      actual: string;
    }
  | { kind: 'missing'; frame: number }
  | { kind: 'error'; message: string }
  | { kind: 'stale' };

/**
 * 补证册预审会话：持有当前册句柄与代际令牌，串行化帧关键段。
 * 一个页面（React 组件或独立 /intake 页）对应一个实例。
 */
export class IntakeSession {
  readonly ledger = new ByteLedger();
  private handles = new Map<number, AlbumHandle>();
  private current: AlbumHandle | null = null;
  private nextLoadId = 1;
  private epoch = 0; // 选册代际：每次选新文件 +1
  private viewSeq = 0; // 点帧序号：每次点帧 +1；选册也会使其失效
  private chain: Promise<unknown> = Promise.resolve();

  /** 选择（可能是同名的另一册）本地文件：只读目录，不读帧。 */
  async loadFile(file: File): Promise<AlbumInfo> {
    const epoch = ++this.epoch;
    this.viewSeq += 1; // 让所有在途/排队的旧帧视图失效
    const { dir, dataStart, headerBytes } = await readRacepackHeader(file, this.ledger);
    if (epoch !== this.epoch) {
      // 读取目录期间又选了更新的文件：本结果作废。
      throw new Error('已切换到更新的补证册');
    }
    const handle: AlbumHandle = {
      loadId: this.nextLoadId++,
      file,
      name: file.name,
      size: file.size,
      dir,
      dataStart,
      headerBytes,
    };
    this.handles.set(handle.loadId, handle);
    this.current = handle;
    return {
      loadId: handle.loadId,
      name: handle.name,
      size: handle.size,
      edition: dir.edition,
      camera: dir.camera,
      frameCount: dir.items.length,
      frames: dir.items.map(i => i.frame),
    };
  }

  currentAlbum(): AlbumInfo | null {
    const h = this.current;
    if (!h) return null;
    return {
      loadId: h.loadId,
      name: h.name,
      size: h.size,
      edition: h.dir.edition,
      camera: h.dir.camera,
      frameCount: h.dir.items.length,
      frames: h.dir.items.map(i => i.frame),
    };
  }

  /**
   * 查看某帧：返回最新一次调用对应的结果；若调用已被更新的选册/点帧取代，
   * 返回 { kind:'stale' } 且不会触碰任何 UI 状态（由调用方忽略）。
   */
  viewFrame(frame: number): Promise<FrameOutcome> {
    const myView = ++this.viewSeq;
    const epoch = this.epoch;
    const handle = this.current;
    const job = this.chain.then(() => this.runView(frame, myView, epoch, handle));
    // 串行链本身永不 reject（runView 内部已收敛为 FrameOutcome）。
    this.chain = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  }

  /** 等待已排队的帧关键段全部结束（验收脚本在突发连点/换册后用于排空在途旧任务）。 */
  whenIdle(): Promise<void> {
    return this.chain.then(
      () => undefined,
      () => undefined,
    );
  }

  private isFresh(myView: number, epoch: number): boolean {
    return myView === this.viewSeq && epoch === this.epoch;
  }

  private async runView(frame: number, myView: number, epoch: number, handle: AlbumHandle | null): Promise<FrameOutcome> {
    if (!handle) return { kind: 'error', message: '请先选择补证册文件' };
    const item = handle.dir.items.find(i => i.frame === frame);
    if (!item) return { kind: 'missing', frame };
    // 排队期间已被更新操作取代：不再读取任何字节。
    if (!this.isFresh(myView, epoch)) return { kind: 'stale' };

    const started = performance.now();
    let frameBytes: { buf: ArrayBuffer; release: () => void } | null = null;
    try {
      frameBytes = await readFrameBytes(handle, item, this.ledger);
      const buf = frameBytes.buf;
      // 读取期间可能发生换册/改点：字节读完后先判代际，旧结果直接丢弃并释放。
      if (!this.isFresh(myView, epoch)) return { kind: 'stale' };

      const actualDigest = await sha256Hex(buf);
      if (!this.isFresh(myView, epoch)) return { kind: 'stale' };

      if (actualDigest !== item.digest) {
        // 坏帧：登记校验值与原件字节不符。只影响这一帧，不抛异常、不影响同册其他帧。
        return {
          kind: 'bad-digest',
          loadId: handle.loadId,
          edition: handle.dir.edition,
          camera: handle.dir.camera,
          frame,
          expected: item.digest,
          actual: actualDigest,
        };
      }

      const canvas = await pngBytesToCanvas(buf);
      if (!this.isFresh(myView, epoch)) return { kind: 'stale' };
      return {
        kind: 'ok',
        loadId: handle.loadId,
        edition: handle.dir.edition,
        camera: handle.dir.camera,
        frame,
        digest: item.digest,
        actualDigest,
        canvas,
        coreMs: performance.now() - started,
      };
    } catch (err) {
      return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
    } finally {
      frameBytes?.release();
    }
  }
}
