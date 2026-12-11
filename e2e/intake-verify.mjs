// 本地补证册预审验收脚本（Chromium + Playwright）。
//
// 验收三段（对应题目）：
//  A. 远跳：选 E1（front）后第一次点距开头较远的第 45 帧 → ≤500ms 出现正确可核验照片；
//  B. 邻近回看：在 45/46/47 三帧间反复核对，逐帧比对实际照片（七格条帧号+色标）、
//     逐次核算“重新读取的原件字节量”恰为该帧登记 length，且不整册读入；
//  C. 同名换册：改选同文件名 finish.racepack 的 E2（side）→ 45 可核验、46 为坏帧
//     （登记 digest 全 0，与实际 SHA-256 不符）出坏帧提示且不成候选、47 仍可核验；
//  全程 window.intakeState().peak 与页面采样 resident ≤ 600 KiB；
//  同页先走完旧双机位签发流程（帧 8），预审后 localStorage 凭证字符串与凭证图片
//  dataURL 完全不变、重开仍是 8/红+8/蓝，并与题给 signed-front/side.png 内容对应。
//  另在独立 /intake/ 静态页上复跑核心三段并验证“回查原凭证”两张图。
import { chromium } from 'playwright';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './serve.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DIST = path.join(ROOT, 'dist');
const LOG = path.join(HERE, 'intake-traffic.jsonl');
const PORT = Number(process.env.INTAKE_PORT ?? 8902);
const BASE = `http://127.0.0.1:${PORT}`;
const BUDGET = 600 * 1024; // 600 KiB
const LATENCY_LIMIT_MS = 500;

const PACK_ROOTS = [
  process.env.INTAKE_FIXTURE_DIR,
  path.join(ROOT, 'public', 'intake'),
  '/task-input/fixture/public/intake',
  '/tmp/fixture/public/intake',
].filter(Boolean);

function resolvePack(edition) {
  for (const root of PACK_ROOTS) {
    const p = path.join(root, edition, 'finish.racepack');
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`找不到 ${edition}/finish.racepack，已尝试：${PACK_ROOTS.join(', ')}`);
}

function readPackInfo(p) {
  const b = fs.readFileSync(p);
  const headerSize = b.readUInt32BE(0);
  const dir = JSON.parse(b.slice(4, 4 + headerSize).toString('utf8'));
  return { file: p, size: b.length, headerSize, dataStart: 4 + headerSize, dir };
}

const E1_PATH = resolvePack('E1');
const E2_PATH = resolvePack('E2');
const E1 = readPackInfo(E1_PATH);
const E2 = readPackInfo(E2_PATH);
const lenOf = (pack, frame) => pack.dir.items.find(i => i.frame === frame).length;
const digestOf = (pack, frame) => pack.dir.items.find(i => i.frame === frame).digest;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  —— ' + detail : ''}`);
}

// 注入页面侧像素解码器（与 e2e/verify.mjs 同一套七格条/色标算法）。
const DECODE_SRC = `
window.__decodeCanvas = (canvas) => {
  const ctx = canvas.getContext('2d');
  let frame = 0;
  for (let k = 0; k < 7; k++) {
    const d = ctx.getImageData(13 + 16 * k - 2, 168, 5, 5).data;
    let s = 0;
    for (let i = 0; i < d.length; i += 4) s += (d[i] + d[i + 1] + d[i + 2]) / 3;
    if (s / (d.length / 4) > 128) frame += 1 << k;
  }
  const l = ctx.getImageData(6, 4, 8, 8).data;
  let r = 0, b = 0;
  for (let i = 0; i < l.length; i += 4) { r += l[i]; b += l[i + 2]; }
  r /= l.length / 4; b /= l.length / 4;
  return { frame, color: r > b + 40 ? 'red' : (b > r + 40 ? 'blue' : 'unknown') };
};
window.__decodeImg = (img) => {
  const c = document.createElement('canvas');
  c.width = 320; c.height = 180;
  c.getContext('2d').drawImage(img, 0, 0, 320, 180);
  return window.__decodeCanvas(c);
};
window.__imgDiff = async (srcA, srcB) => {
  const load = (src) => new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = rej;
    img.src = src;
  });
  const [a, b] = await Promise.all([load(srcA), load(srcB)]);
  const c = document.createElement('canvas'); c.width = 320; c.height = 180;
  const ctx = c.getContext('2d');
  ctx.drawImage(a, 0, 0, 320, 180);
  const da = ctx.getImageData(0, 0, 320, 180).data;
  ctx.clearRect(0, 0, 320, 180);
  ctx.drawImage(b, 0, 0, 320, 180);
  const db = ctx.getImageData(0, 0, 320, 180).data;
  let sum = 0, n = 0;
  for (let i = 0; i < da.length; i += 4) {
    sum += Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]);
    n += 3;
  }
  return { meanAbs: sum / n };
};
`;

async function startByteMonitor(page) {
  await page.evaluate(() => {
    window.__byteSamples = [];
    window.__byteMonitor = setInterval(() => {
      const s = window.intakeState && window.intakeState();
      if (s) window.__byteSamples.push(s.resident);
    }, 2);
  });
}
async function stopByteMonitor(page) {
  return page.evaluate(() => {
    clearInterval(window.__byteMonitor);
    const samples = window.__byteSamples || [];
    return { maxSampledResident: samples.length ? Math.max(...samples) : 0, samples: samples.length };
  });
}
async function ledger(page) {
  return page.evaluate(() => window.intakeState());
}

// 点击帧按钮并等待页面标记落到指定状态；返回标记与 Node 侧耗时。
async function clickFrameAwait(page, selector, frame, status) {
  await page.evaluate(() => { window.__intakeLastResult = null; });
  const tNode = Date.now();
  await page.click(selector);
  await page.waitForFunction(
    ({ f, s }) => {
      const m = window.__intakeLastResult;
      return !!m && m.frame === f && m.status === s;
    },
    { f: frame, s: status },
    { timeout: 3000 },
  );
  const nodeMs = Date.now() - tNode;
  const marker = await page.evaluate(() => window.__intakeLastResult);
  return { marker, nodeMs };
}

async function decodeIntakeCanvas(page) {
  return page.evaluate(() => window.__decodeCanvas(document.querySelector('#intake-canvas')));
}

async function runMainPage(browser) {
  const ctx = await browser.newContext();
  await ctx.addInitScript(DECODE_SRC);
  const page = await ctx.newPage();
  const timings = [];
  let receiptRawBefore = null;
  let receiptImgsBefore = null;

  try {
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

    // ---------- 0. 同一页先建立并打开“已签证据”（旧双机位签发流程，帧 8） ----------
    await page.waitForFunction(() => !document.querySelector('#approve').disabled, null, { timeout: 15000 });
    const f8 = await page.evaluate(() => window.__panel ? window.__panel('front') : window.__decodeCanvas(document.querySelector('figure[data-camera="front"] canvas')));
    const s8 = await page.evaluate(() => window.__decodeCanvas(document.querySelector('figure[data-camera="side"] canvas')));
    check('旧证据：默认点 8 正面画面 FRAME 008 红标', f8.frame === 8 && f8.color === 'red', JSON.stringify(f8));
    check('旧证据：默认点 8 侧面画面 FRAME 008 蓝标', s8.frame === 8 && s8.color === 'blue', JSON.stringify(s8));
    await page.click('#approve');
    await page.waitForSelector('#receipt img', { timeout: 5000 });
    const receiptDecoded = await page.evaluate(() => [...document.querySelectorAll('#receipt img')].map(i => window.__decodeImg(i)));
    check('旧证据：签发凭证含 8/红 + 8/蓝两张实际画面',
      receiptDecoded.length === 2 && receiptDecoded[0].frame === 8 && receiptDecoded[0].color === 'red' && receiptDecoded[1].frame === 8 && receiptDecoded[1].color === 'blue',
      JSON.stringify(receiptDecoded));
    receiptRawBefore = await page.evaluate(() => localStorage.getItem('finish-review-receipts-v1'));
    receiptImgsBefore = await page.evaluate(() => [...document.querySelectorAll('#receipt img')].map(i => i.src));
    check('旧证据：localStorage 凭证已持久化', typeof receiptRawBefore === 'string' && receiptRawBefore.includes('"point":8'), `len=${receiptRawBefore?.length}`);
    await page.click('#receipt button'); // 关闭凭证
    await page.waitForSelector('#receipt', { state: 'detached' });

    // ---------- 字节采样 + 选 E1（同名册之一，front，48 帧全可核验） ----------
    await startByteMonitor(page);
    await page.setInputFiles('#file', E1_PATH);
    await page.waitForFunction(() => window.__intakeSession && window.__intakeSession.currentAlbum()?.edition === 'E1', null, { timeout: 5000 });
    await page.waitForFunction(() => document.querySelector('#album').textContent.includes('E1'), null, { timeout: 5000 });
    const fileValue = await page.inputValue('#file');
    check('同名前提：E1 文件输入名同为 finish.racepack', fileValue.endsWith('finish.racepack'), fileValue);
    let st = await ledger(page);
    check('远跳前：选册只读目录，未整册读入（read < 64 KiB）', st.read < 64 * 1024, `read=${st.read}B calls=${st.calls} peak=${st.peak}B`);
    check('字节预算：选册后峰值 ≤ 600 KiB', st.peak <= BUDGET, `peak=${st.peak}`);

    // ---------- A. 远跳：第一次点距开头较远的第 45 帧 ----------
    {
      const readBefore = (await ledger(page)).read;
      const { marker, nodeMs } = await clickFrameAwait(page, '#intake-frame-45', 45, 'ok');
      const readAfter = (await ledger(page)).read;
      const dec = await decodeIntakeCanvas(page);
      const delta = readAfter - readBefore;
      const expectedLen = lenOf(E1, 45);
      timings.push(['E1 远跳 45', marker.ms, nodeMs]);
      check('A 远跳：点选→可核验结果 ≤500ms（页面计时）', marker.ms <= LATENCY_LIMIT_MS, `${marker.ms.toFixed(1)} ms`);
      check('A 远跳：点选→画面呈现 ≤500ms（Playwright 墙钟）', nodeMs <= LATENCY_LIMIT_MS, `${nodeMs} ms`);
      check('A 远跳：实际照片为 E1/front 第 45 帧（红标+七格条）', dec.frame === 45 && dec.color === 'red', JSON.stringify(dec));
      check('A 远跳：状态文案为核验通过并列入候选',
        (await page.textContent('#status')).includes('SHA-256 与登记值一致') &&
        await page.locator('[data-candidate-key="E1:front:45"]').count() === 1,
        (await page.textContent('#status')).slice(0, 80));
      check('A 远跳：本次重新读取字节恰为登记 length（132181）', delta === expectedLen, `delta=${delta} expected=${expectedLen}`);
      st = await ledger(page);
      check('A 远跳：帧字节释放后 resident=0 且峰值 ≤600KiB', st.resident === 0 && st.peak <= BUDGET, `resident=${st.resident} peak=${st.peak}`);
    }

    // ---------- B. 邻近三帧 45/46/47 反复核对（含重复回看） ----------
    const seq = [46, 47, 46, 45, 47, 45];
    for (const frame of seq) {
      const readBefore = (await ledger(page)).read;
      const { marker, nodeMs } = await clickFrameAwait(page, `#intake-frame-${frame}`, frame, 'ok');
      const readAfter = (await ledger(page)).read;
      const dec = await decodeIntakeCanvas(page);
      const expectedLen = lenOf(E1, frame);
      timings.push([`E1 邻近 ${frame}`, marker.ms, nodeMs]);
      check(`B 邻近回看 E1 第${frame}帧：≤500ms`, marker.ms <= LATENCY_LIMIT_MS && nodeMs <= LATENCY_LIMIT_MS, `page=${marker.ms.toFixed(1)} node=${nodeMs}ms`);
      check(`B 邻近回看 E1 第${frame}帧：实际照片帧号/红标正确`, dec.frame === frame && dec.color === 'red', JSON.stringify(dec));
      check(`B 邻近回看 E1 第${frame}帧：重读字节=登记 length`, readAfter - readBefore === expectedLen, `delta=${readAfter - readBefore} expected=${expectedLen}`);
      const btnVerify = await page.getAttribute(`#intake-frame-${frame}`, 'data-verify');
      check(`B 邻近回看 E1 第${frame}帧：按钮标记 ✓`, btnVerify === 'ok', `data-verify=${btnVerify}`);
    }
    for (const f of [45, 46, 47]) {
      check(`B 候选栏含 E1:front:${f}`, await page.locator(`[data-candidate-key="E1:front:${f}"]`).count() === 1, '');
    }

    // 突发连点 + 不等待即换册：旧册迟到结果不得顶进当前栏（结构性令牌守卫）。
    await page.evaluate(() => {
      document.querySelector('#intake-frame-47').click();
      document.querySelector('#intake-frame-46').click();
    });
    await page.setInputFiles('#file', E2_PATH); // 立即换同名第二册
    await page.waitForFunction(() => window.__intakeSession && window.__intakeSession.currentAlbum()?.edition === 'E2', null, { timeout: 5000 });
    await page.waitForFunction(() => document.querySelector('#album').textContent.includes('E2'), null, { timeout: 5000 });
    // 排空突发连点产生的旧册在途/排队任务，使随后的计时点击在空闲串行链路上测量
    // （题目要求的 500ms 针对“点选→结果”的正常核对操作，而非压测队列等待）。
    await page.evaluate(() => window.__intakeSession.whenIdle());
    const fileValue2 = await page.inputValue('#file');
    check('C 同名换册：第二个文件输入名仍为 finish.racepack', fileValue2.endsWith('finish.racepack'), fileValue2);
    st = await ledger(page);
    check('C 换册后：记账峰值仍 ≤600KiB（含在途旧册资料）', st.peak <= BUDGET, `peak=${st.peak} resident=${st.resident}`);

    // ---------- C. E2（side）邻近三帧：45 好、46 坏、47 好，再反复 ----------
    {
      const readBefore = (await ledger(page)).read;
      const { marker, nodeMs } = await clickFrameAwait(page, '#intake-frame-45', 45, 'ok');
      const readAfter = (await ledger(page)).read;
      const dec = await decodeIntakeCanvas(page);
      timings.push(['E2 换册后 45', marker.ms, nodeMs]);
      check('C E2 第45帧：≤500ms 且实际照片为 side/蓝标 45',
        marker.ms <= LATENCY_LIMIT_MS && nodeMs <= LATENCY_LIMIT_MS && dec.frame === 45 && dec.color === 'blue',
        `${marker.ms.toFixed(1)}ms ${JSON.stringify(dec)}`);
      check('C E2 第45帧：重读字节=登记 length', readAfter - readBefore === lenOf(E2, 45), `delta=${readAfter - readBefore}`);
    }
    {
      // 坏帧 46：登记 digest 为全 0，必然与实际不符。
      const registered = digestOf(E2, 46);
      check('数据前提：E2 第46帧登记校验值为全 0（坏帧）', /^0{64}$/.test(registered), registered.slice(0, 24));
      const readBefore = (await ledger(page)).read;
      const { marker, nodeMs } = await clickFrameAwait(page, '#intake-frame-46', 46, 'bad-digest');
      const readAfter = (await ledger(page)).read;
      timings.push(['E2 坏帧 46', marker.ms, nodeMs]);
      const badVisible = await page.locator('#intake-bad').isVisible();
      const badText = (await page.textContent('#intake-bad')) ?? '';
      const statusTone = await page.getAttribute('#status', 'data-tone');
      const canvasStatus = await page.getAttribute('#intake-canvas', 'data-status');
      const btnBad = await page.getAttribute('#intake-frame-46', 'data-verify');
      const btnText = (await page.textContent('#intake-frame-46')) ?? '';
      const candidateBad = await page.locator('[data-candidate-key="E2:side:46"]').count();
      check('C 坏帧 46：≤500ms 返回不能核验结果', marker.ms <= LATENCY_LIMIT_MS && nodeMs <= LATENCY_LIMIT_MS, `page=${marker.ms.toFixed(1)} node=${nodeMs}ms`);
      check('C 坏帧 46：显示坏帧提示且含“不符/46”', badVisible && badText.includes('不符') && badText.includes('46'), badText.slice(0, 120));
      check('C 坏帧 46：状态 tone=bad、画布标记 bad', statusTone === 'bad' && canvasStatus === 'bad', `tone=${statusTone} canvas=${canvasStatus}`);
      check('C 坏帧 46：帧按钮标记坏帧', btnBad === 'bad' && btnText.includes('坏帧'), `verify=${btnBad} text=${btnText}`);
      check('C 坏帧 46：不进入补证候选栏', candidateBad === 0, `count=${candidateBad}`);
      check('C 坏帧 46：仍按登记 length 读取了原件字节（只校验失败，不跳过读取）', readAfter - readBefore === lenOf(E2, 46), `delta=${readAfter - readBefore} expected=${lenOf(E2, 46)}`);
      check('C 坏帧 46：标记中带登记值与实际值', !!marker.detail && marker.detail.includes('不符'), '');
    }
    {
      const { marker, nodeMs } = await clickFrameAwait(page, '#intake-frame-47', 47, 'ok');
      const dec = await decodeIntakeCanvas(page);
      timings.push(['E2 第47帧', marker.ms, nodeMs]);
      check('C 坏帧只影响自己：E2 第47帧仍 ≤500ms 可核验且为蓝标 47',
        marker.ms <= LATENCY_LIMIT_MS && nodeMs <= LATENCY_LIMIT_MS && dec.frame === 47 && dec.color === 'blue',
        `${marker.ms.toFixed(1)}ms ${JSON.stringify(dec)}`);
      check('C E2:side:47 进入候选', await page.locator('[data-candidate-key="E2:side:47"]').count() === 1, '');
      // 再在 45/47 间回看一次，确认坏帧之后邻帧反复核对正常。
      for (const f of [45, 47, 45]) {
        const { marker: m2 } = await clickFrameAwait(page, `#intake-frame-${f}`, f, 'ok');
        const dec2 = await decodeIntakeCanvas(page);
        check(`C 换册后邻近回看 E2 第${f}帧正确且 ≤500ms`, m2.ms <= LATENCY_LIMIT_MS && dec2.frame === f && dec2.color === 'blue', `${m2.ms.toFixed(1)}ms ${JSON.stringify(dec2)}`);
      }
    }
    // E1 候选在换册/坏帧后仍然保留且未被改写。
    for (const key of ['E1:front:45', 'E1:front:46', 'E1:front:47', 'E2:side:45', 'E2:side:47']) {
      check(`候选栏保留 ${key}`, await page.locator(`[data-candidate-key="${key}"]`).count() === 1, '');
    }

    // ---------- 字节预算总核算（含 2ms 采样） ----------
    const sample = await stopByteMonitor(page);
    st = await ledger(page);
    const meterPeakAttr = Number(await page.getAttribute('#intake-meter', 'data-peak'));
    const meterOverClass = await page.locator('#intake-meter.over').count();
    console.log(`INFO  记账：resident=${st.resident} peak=${st.peak} maxChunk=${st.maxChunk} read=${st.read} calls=${st.calls} overBudget=${st.overBudget}；采样最大 resident=${sample.maxSampledResident}（${sample.samples} 个采样）`);
    check('预算：记账峰值 ≤ 600 KiB', st.peak <= BUDGET, `peak=${st.peak} (${(st.peak / 1024).toFixed(1)} KiB)`);
    check('预算：2ms 采样到的同时驻留字节 ≤ 600 KiB', sample.maxSampledResident <= BUDGET, `max=${sample.maxSampledResident}`);
    check('预算：无越界计数且 meter DOM 峰值一致、无 over 样式', st.overBudget === 0 && meterPeakAttr === st.peak && meterOverClass === 0,
      `overBudget=${st.overBudget} attrPeak=${meterPeakAttr} overClass=${meterOverClass}`);
    check('预算：单块读取 ≤ 单帧最大 PNG（< 200 KiB），从未整册读取', st.maxChunk < 200 * 1024 && st.read < E1.size + E2.size,
      `maxChunk=${st.maxChunk} totalRead=${st.read} packs=${E1.size + E2.size}`);
    check('预算：场景结束时无原件字节驻留', st.resident === 0, `resident=${st.resident}`);

    // ---------- 旧凭证仍对应同一内容：localStorage 与图片 dataURL 均未被预审改写 ----------
    const receiptRawAfter = await page.evaluate(() => localStorage.getItem('finish-review-receipts-v1'));
    check('旧证据：预审后 localStorage 凭证原文逐字节不变', receiptRawAfter === receiptRawBefore,
      receiptRawAfter === receiptRawBefore ? 'same' : 'CHANGED');
    await page.click('#history');
    await page.waitForSelector('#receipt img', { timeout: 5000 });
    const receiptImgsAfter = await page.evaluate(() => [...document.querySelectorAll('#receipt img')].map(i => i.src));
    check('旧证据：重开凭证的两张图片 dataURL 与签发时完全一致',
      JSON.stringify(receiptImgsAfter) === JSON.stringify(receiptImgsBefore),
      receiptImgsAfter.length === 2 ? `${receiptImgsAfter[0].length}/${receiptImgsAfter[1].length} chars` : 'missing');
    const reopenDecoded = await page.evaluate(() => [...document.querySelectorAll('#receipt img')].map(i => window.__decodeImg(i)));
    check('旧证据：预审后重开凭证仍为 8/红 + 8/蓝',
      reopenDecoded.length === 2 && reopenDecoded[0].frame === 8 && reopenDecoded[0].color === 'red' && reopenDecoded[1].frame === 8 && reopenDecoded[1].color === 'blue',
      JSON.stringify(reopenDecoded));
    // 与题给 signed-front/side.png（= E1/E2 第 8 帧原件）做像素内容对应核对。
    const diffFront = await page.evaluate(() => window.__imgDiff([...document.querySelectorAll('#receipt img')][0].src, '/intake/signed-front.png'));
    const diffSide = await page.evaluate(() => window.__imgDiff([...document.querySelectorAll('#receipt img')][1].src, '/intake/signed-side.png'));
    console.log(`INFO  旧凭证画面 vs 题给 signed PNG 平均通道差：front=${diffFront.meanAbs.toFixed(2)} side=${diffSide.meanAbs.toFixed(2)}（0..255）`);
    check('旧证据：凭证正面画面与 signed-front.png 内容对应（均值差 < 30）', diffFront.meanAbs < 30, `meanAbs=${diffFront.meanAbs.toFixed(2)}`);
    check('旧证据：凭证侧面画面与 signed-side.png 内容对应（均值差 < 30）', diffSide.meanAbs < 30, `meanAbs=${diffSide.meanAbs.toFixed(2)}`);

    console.log('\n主页面各点选响应耗时（页面 handler ms / Playwright 墙钟 ms）：');
    for (const [name, a, b] of timings) console.log(`  ${name}: ${a.toFixed(1)} / ${b} ms`);
  } finally {
    await ctx.close();
  }
}

async function runStandalonePage(browser) {
  const ctx = await browser.newContext();
  await ctx.addInitScript(DECODE_SRC);
  const page = await ctx.newPage();
  try {
    await page.goto(BASE + '/intake/', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#file', { timeout: 5000 });

    await page.setInputFiles('#file', E1_PATH);
    await page.waitForFunction(() => document.querySelector('#album').textContent.includes('E1'), null, { timeout: 5000 });
    let { marker, nodeMs } = await clickFrameAwait(page, '[data-frame="45"]', 45, 'ok');
    let dec = await page.evaluate(() => window.__decodeCanvas(document.querySelector('#intake-canvas')));
    check('/intake 独立页：E1 远跳 45 ≤500ms 且红标正确', marker.ms <= 500 && nodeMs <= 500 && dec.frame === 45 && dec.color === 'red', `${marker.ms.toFixed(1)}ms ${JSON.stringify(dec)}`);
    for (const f of [46, 47, 46]) {
      ({ marker } = await clickFrameAwait(page, `[data-frame="${f}"]`, f, 'ok'));
      dec = await page.evaluate(() => window.__decodeCanvas(document.querySelector('#intake-canvas')));
      check(`/intake 独立页：邻近 ${f} 正确且 ≤500ms`, marker.ms <= 500 && dec.frame === f && dec.color === 'red', `${marker.ms.toFixed(1)}ms ${JSON.stringify(dec)}`);
    }

    await page.setInputFiles('#file', E2_PATH);
    await page.waitForFunction(() => document.querySelector('#album').textContent.includes('E2'), null, { timeout: 5000 });
    ({ marker } = await clickFrameAwait(page, '[data-frame="45"]', 45, 'ok'));
    dec = await page.evaluate(() => window.__decodeCanvas(document.querySelector('#intake-canvas')));
    check('/intake 独立页：换 E2 后 45 蓝标正确', dec.frame === 45 && dec.color === 'blue' && marker.status === 'ok', JSON.stringify(dec));
    ({ marker } = await clickFrameAwait(page, '[data-frame="46"]', 46, 'bad-digest'));
    const badVisible = await page.locator('#intake-bad').isVisible();
    check('/intake 独立页：E2 坏帧 46 出坏帧提示', marker.status === 'bad-digest' && badVisible && (await page.textContent('#intake-bad')).includes('不符'), '');
    ({ marker } = await clickFrameAwait(page, '[data-frame="47"]', 47, 'ok'));
    dec = await page.evaluate(() => window.__decodeCanvas(document.querySelector('#intake-canvas')));
    check('/intake 独立页：坏帧后 47 仍可核验', dec.frame === 47 && dec.color === 'blue', JSON.stringify(dec));
    const st = await page.evaluate(() => window.intakeState());
    check('/intake 独立页：峰值字节 ≤600 KiB', st.peak <= BUDGET, `peak=${st.peak}`);

    // 旧凭证回查：两张 signed PNG 解码为 8/红、8/蓝。
    await page.click('#old');
    await page.waitForSelector('#proof img', { state: 'visible' });
    const proof = await page.evaluate(() => [...document.querySelectorAll('#proof img')].map(i => window.__decodeImg(i)));
    check('/intake 独立页：回查原凭证两张图为 8/红 + 8/蓝',
      proof.length === 2 && proof[0].frame === 8 && proof[0].color === 'red' && proof[1].frame === 8 && proof[1].color === 'blue',
      JSON.stringify(proof));
  } finally {
    await ctx.close();
  }
}

async function main() {
  console.log(`Racepack：E1=${E1_PATH}（${E1.dir.edition}/${E1.dir.camera}，${E1.dir.items.length} 帧，${E1.size} B）`);
  console.log(`Racepack：E2=${E2_PATH}（${E2.dir.edition}/${E2.dir.camera}，${E2.dir.items.length} 帧，${E2.size} B）`);
  console.log(`E2 帧46 登记 digest=${digestOf(E2, 46)}`);
  if (!fs.existsSync(DIST)) {
    console.log('dist 不存在，先执行 npm run build…');
    execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  } else if (process.env.INTAKE_REBUILD === '1') {
    execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  }
  fs.writeFileSync(LOG, '');
  const server = await startServer(DIST, PORT, LOG);
  const browser = await chromium.launch();
  try {
    await runMainPage(browser);
    await runStandalonePage(browser);
  } finally {
    await browser.close();
    await server.close();
  }
  const failed = results.filter(r => !r.ok);
  console.log(`\n补证预审验收：${results.length - failed.length}/${results.length} 项通过`);
  if (failed.length > 0) {
    console.log('失败项：');
    for (const r of failed) console.log(`  - ${r.name} :: ${r.detail}`);
    process.exit(1);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
