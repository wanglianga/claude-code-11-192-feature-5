# 轮滑赛终点双机位复核席 · 本地补证册预审

裁判复核席：并看终点**正面（红标）**与**侧面（蓝标）**两路录像，在给定比赛帧停看、前后换点、签发双机位复核凭证，凭证可随时重新打开签发时的两张实际画面。

本轮在**同一页面**新增「本地补证册预审」：裁判用 Chromium 选择外场边裁相机导出的两册原尺寸连拍册（`E1/finish.racepack`、`E2/finish.racepack`，**文件名相同、内容不同**），先远跳、再在邻近三帧间反复核对、最后同名换册；每一帧只在原始字节经 SHA-256 核验一致并解出实际照片后才成为补证候选，坏帧只标记它自己，既有判线凭证不被预审改写。

技术栈：React 19 + TypeScript + Vite，纯前端静态站点（`dist/` 可任意静态托管，亦可由仓库内 Dockerfile + nginx 一键启动）。

## 本地启动

```bash
npm ci                 # 安装应用依赖（npm 源已按环境配置）
npm run dev            # 开发模式，http://127.0.0.1:5173
```

生产构建与本地预览：

```bash
npm run build          # 产出 dist/（会把 public/ 下的录像与补证册原样拷入）
npm run preview        # 或：/opt/python-3.12/bin/python3 -m http.server 8765 --bind 127.0.0.1 --directory dist
```

打开 `http://127.0.0.1:5173/`（或静态服务地址）即复核席首页；补证预审区就在复核画面与「已签凭证」之间。独立的补证预审页入口为 `/intake/`（功能与钩子和主页预审区一致，旧凭证回查使用随包 `signed-front.png` / `signed-side.png`）。

## Docker 一键启动

```bash
docker compose up --build      # 之后访问 http://localhost:8080
```

或：

```bash
docker build -t skating-finish-review .
docker run -p 8080:80 skating-finish-review
```

镜像为多阶段构建：Node 22 执行 `npm ci && npm run build`，nginx 1.27 托管 `dist/`（gzip 与缓存策略见 `nginx.conf`）。题给录像（`public/match/`，约 2.7 MiB）与两册补证原件（`public/intake/E1|E2/*.racepack`，约 13 MiB）都在构建上下文内并被拷入镜像，容器内无需外挂数据。

## 测试账号

本题无账号体系：复核席面向单席裁判，打开即用，无登录态。旧复核数据（帧缓存）按“轮”保存在页面内存；已签凭证保存在浏览器 `localStorage`（键 `finish-review-receipts-v1`），刷新后仍可打开。补证候选只保存在预审区内存中，**不写入 localStorage、不触碰已签凭证**。

## 功能与使用

### 既有双机位判线复核（保持不变）

- 顶部按钮选择核对点（比赛帧 8 / 10 / 12 / 32 / 46 / 70，从 0 起计，24 帧/秒）；`←`/`→` 前后换点，数字键 `1`–`6` 直达。
- 两路画面均取自对应比赛帧并逐帧自校验（底边七格明暗条解出的帧号须等于请求帧、左上色标须匹配机位），通过才显示「✓ 已校验」。
- 两路齐备且校验通过才可签发；侧面机位在帧 63 后停录，点 70 只能单路查看、签发禁用。
- 签发后凭证进入「已签凭证」列表，可重开签发当下两张实际像素（dataURL + 帧号 + 轮次 + 时间）。

### 本地补证册预审（本轮新增）

两册原件已随仓库放在 `public/intake/`（与题给 `/task-input/fixture/public/intake/` 同源）：

| 册 | 目录登记 | 帧数 | 帧范围 | 校验情况 |
| --- | --- | --- | --- | --- |
| `E1/finish.racepack` | edition=E1，camera=front（红标） | 48 | 比赛帧 0–47 | 全部 48 帧 SHA-256 与登记值一致 |
| `E2/finish.racepack` | edition=E2，camera=side（蓝标） | 48 | 比赛帧 0–47 | 仅**第 46 帧**登记 digest 为全 `0`，与该帧 PNG 实际 SHA-256 不符（坏帧） |

`.racepack` 格式：前 4 字节为大端 uint32 目录字节数 H；其后 H 字节是 UTF-8 JSON 目录 `{ edition, camera, items:[{frame, offset, length, digest}] }`；目录之后依次排列各帧原始 PNG；`offset` 相对于“目录后第一字节”（文件偏移 `4+H`），`length` 为 PNG 字节数，`digest` 为该 PNG 字节的 SHA-256。

推荐验收操作（与 `e2e/intake-verify.mjs` 一致）：

1. 在首页先按默认点 8 完成一次双机位签发（或直接使用已有凭证），确认页面下方「已签凭证」可重开。
2. 在「本地补证册预审」点 **Choose File / 选择补证册**，选 `public/intake/E1/finish.racepack`；`#album` 显示 `册号 E1 ｜ 正面机位 front（红标）｜ 48 帧 ｜ 文件 finish.racepack`。
3. **远跳**：第一次点「第 45 帧」（目录偏移接近册尾，属远距离帧）——应在 500 ms 内显示红标 `FRAME 045` 实际照片，状态变为“SHA-256 一致、可核验、已列入补证候选”。
4. **邻近回看**：在「第 45 / 46 / 47 帧」之间反复点选（也可用全部帧网格或“远跳帧号”输入框），每张照片的七格条帧号与色标都必须与所点帧/机位一致；每次点选都按该帧 `length` 重新范围读取原件。
5. **同名换册**：再次用文件选择器选 `public/intake/E2/finish.racepack`（输入框文件名仍是 `finish.racepack`）；点 45 显示蓝标 `FRAME 045`；点 **46** 出现红色坏帧提示（登记值全 0 vs 实际摘要），画布显示“校验未通过 · 不可核验”，46 **不进入候选栏**；再点 47 仍正常显示蓝标 `FRAME 047`——坏帧只影响它自己。
6. 观察字节记账条：`峰值 … B / 预算 614400 B（600 KiB）` 始终不越界；切到 E2 后 E1 的候选仍保留（其“重新查看”按钮在当前册不同时禁用，需重新选册）。
7. 预审结束后重开下方已签凭证：两张画面仍是签发时的 `FRAME 008`（红/蓝），`localStorage` 中凭证原文不变。

自动化钩子（供验收脚本/控制台使用）：

- `window.intakeState()` → `{ resident, peak, read, calls, maxChunk, overBudget, budget }`：补证原件已读字节的真实记账（`resident` 为当前驻留，`peak` 为整场峰值，含在途与切册资料）。
- `window.__intakeLastResult`：最近一次点帧结果 `{ frame, edition, status:'ok'|'bad-digest'|'error'|..., ms, coreMs, detail }`。
- `window.__intakeSession`：预审会话实例（`currentAlbum()`、`viewFrame(f)`、`whenIdle()` 等）。

## 设计要点（对旧席位缺陷的修复）

| 旧席位/旧样例缺陷 | 本实现 |
| --- | --- |
| 选一本就 `file.arrayBuffer()` 把整册（约 6.3 MiB）读入浏览器并长期持有 | 先只读 4 字节目录长度与目录 JSON（约 6 KiB）；每帧只用 `File.slice(offset, offset+length)` 范围读取约 132 KiB，核验/解码后立即释放缓冲；`ByteLedger` 全程记账，同场峰值硬约束 600 KiB（实测峰值 132,194 B ≈ 129.1 KiB） |
| 选第二本后，第一本迟到的画面仍可能顶进当前补证栏 | 选册代际 `epoch` + 点帧序号 `viewSeq` 双令牌；帧关键段（取字节→摘要→解码）走串行链；过期结果一律判 `stale` 丢弃，组件侧另有 UI 令牌，绝不写入当前画面/候选栏 |
| 只看画面、不验原件 | 每帧对原始 PNG 字节计算 SHA-256 并与目录 `digest` 比对；一致才解码成照片并加入候选；不符（E2 第 46 帧）给出带登记值/实际值的坏帧告警，且只标记该帧 |
| 预审可能改写旧判线凭证 | 预审是独立 React 区与独立内存候选；不调用签发、不写 `finish-review-receipts-v1`；验收逐字节比对预审前后的 localStorage 凭证与图片 dataURL |
| 远跳/连点无延迟与字节约束 | 本地范围读 + 摘要 + 320×180 解码，实测点选→结果页面计时 24–51 ms、Playwright 墙钟 60–102 ms（要求 ≤ 500 ms）；2 ms 间隔采样驻留字节峰值与记账峰值一致 |

核心代码：`src/intake/racepack.ts`（格式解析、范围读取、SHA-256、记账器、代际会话）、`src/intake/IntakeReview.tsx`（主页预审 UI）；独立页 `public/intake/index.html` + `public/intake/intake.js`（同约束原生实现）。

## 验证方式

### 自动验收（本环境已实际执行）

`e2e/` 内含节流静态服务器（4 Mbps 链路 + 100 ms 往返，全局令牌桶，`serve.mjs`）与两套 Playwright（Chromium）验收脚本。依赖已在本容器安装（Playwright 1.49.1，使用本机缓存的 `chromium-1148`）：

```bash
npm ci                        # 仓库根：安装应用依赖（若尚未安装）
cd e2e
npm ci                        # 安装 Playwright 1.49.1
npx playwright install chromium   # 本容器已有缓存，可跳过
npm run verify                # 旧双机位复核席 5 场景 22 项
npm run verify:intake         # 本轮补证预审 81 项（自动先复用/构建 dist，端口 8902）
npm run verify:all            # 先 22 项回归，再 81 项预审
```

`intake-verify.mjs` 会按 `INTAKE_FIXTURE_DIR` → `../public/intake` → `/task-input/fixture/public/intake` → `/tmp/fixture/public/intake` 的顺序定位两册；脚本内自行解析目录的 `length/digest` 作为断言基准。

### 本环境实际执行的验证结论（2026-12-11）

- `npx tsc --noEmit`：通过（strict + noUnusedLocals）。
- `npm run build`：通过；产物 `dist/assets/index-*.js` gzip ≈ 67.7 KB；`dist/intake/`（两册、独立页、signed PNG）与 `dist/match/`（30 个录像/索引文件）均随 `public/` 拷入。
- `cd e2e && npm run verify`：**22/22 通过**（含首点 8 在 4 Mbps+100 ms 下 1033 ms 可签发、远跳 70 侧面判未覆盖并禁签、返回已核对点 38–61 ms、快速换点无残留、刷新后凭证仍为 12/12、流量只取 short 片段）。
- `cd e2e && npm run verify:all`（最终一次完整执行，退出码 0）：旧套件 **22/22**、补证预审 **81/81**。关键实测：
  - 远跳 E1 第 45 帧：页面计时 **47.0 ms** / 墙钟 96 ms；解码实际照片 `{frame:45,color:'red'}`；本次重读字节 **132181 B**，与目录登记 `length` 逐字节相等。
  - 邻近三帧 45/46/47 反复 6 次 + E2 换册后 45/46/47 与再回看：页面计时区间 **27.4–47.0 ms**（全部 ≤ 500 ms）；每张照片七格条帧号与红/蓝色标全部正确；每次点选的读取增量都恰等于该帧登记 `length`。
  - 同名换册：两次文件输入名均为 `finish.racepack`；E2 第 46 帧在 **46.2 ms** 返回 `bad-digest`，坏帧提示可见、`#intake-bad` 含登记全 0 摘要与实际 `b5f49054…08385f`、按钮标记“坏帧”、候选栏无 `E2:side:46`；随后 47 帧 27.4 ms 核验为蓝标 47；E1 三帧与 E2 45/47 候选全程保留。
  - 字节核算：整场 `peak=132194 B`（129.1 KiB）、`maxChunk=132194 B`、`overBudget=0`；2 ms 间隔采样 383–511 个驻留样本最大值同为 132194 B；结束时 `resident=0`；选册后仅读 5880 B（4 + 目录），从未整册读取（累计读 1,861,908 B / 18 次均为目录与单帧区间）。
  - 旧凭证：预审前后 `localStorage['finish-review-receipts-v1']` 字符串逐字节相同；重开凭证两张图片 dataURL 与签发时完全一致（172850/172530 字符），解码仍为 8/红 + 8/蓝；与题给 `signed-front.png`/`signed-side.png` 的平均通道差分别为 **10.41 / 10.25（0–255，差异来自 webm 有损编码）**，内容对应。
  - 独立 `/intake/` 页同样跑通远跳/邻近/同名换册/坏帧/字节预算，且「回查原凭证」两张图解码为 8/红 + 8/蓝。
- 另用 Chromium 截图人工核对了主页 E1-45 实际照片、E2-46 坏帧态、整页新旧证据同页共存与 `/intake/` 独立页，控制台无报错。
- 本容器**没有 `docker`/`podman` CLI 与守护进程**，Docker 镜像构建未在此环境实际执行；`Dockerfile` 与 `docker-compose.yml` 沿用上述已实际跑通的 `npm ci` + `npm run build`（Node 22）与 nginx 静态托管，配置文件行尾已统一为 LF。

### 手动验证

1. `npm run build` 后用任意静态服务器托管 `dist/`（或 `docker compose up`）。
2. 首页停在核对点 8：两路约 1 秒内出现 `FRAME 008`（红/蓝），签发后在底部「已签凭证」可重开。
3. 到「本地补证册预审」选择 `public/intake/E1/finish.racepack`，点第 45 帧看到红标 FRAME 045；连点 45/46/47 照片帧号随之正确切换。
4. 改选 `public/intake/E2/finish.racepack`：45/47 为蓝标正确画面，46 出现坏帧告警且不进候选；记账峰值始终低于 600 KiB。
5. 刷新页面后旧凭证仍在；预审操作前后凭证内容不变。

## 目录结构

```
├── index.html / vite.config.ts / tsconfig.json
├── Dockerfile / docker-compose.yml / nginx.conf / .dockerignore
├── src/
│   ├── main.tsx            入口（React StrictMode）
│   ├── App.tsx             核对点导航、轮次、凭证列表（localStorage）+ 挂载预审区
│   ├── review.tsx          复核席取帧视图、签发门槛、凭证视图
│   ├── video.ts            片段懒加载、帧→本机时间换算、七格条/色标自校验
│   ├── style.css           复核席 + 补证预审样式
│   └── intake/
│       ├── racepack.ts     racepack 解析/范围读/SHA-256/字节记账/代际会话
│       └── IntakeReview.tsx  主页补证预审组件（文件选择、远跳、邻近三帧、候选、计量钩子）
├── public/
│   ├── match/              随题录像（whole/block/short 片段与 index.json）
│   └── intake/
│       ├── index.html / intake.js   独立 /intake/ 预审页（同约束原生实现）
│       ├── signed-front.png / signed-side.png   已签 R1 正面/侧面第 8 帧原件
│       └── E1/finish.racepack、E2/finish.racepack  两册连拍原件（同名异内容）
└── e2e/
    ├── serve.mjs           节流静态服务器 + 流量日志
    ├── verify.mjs          旧复核席 22 项验收（npm run verify）
    ├── intake-verify.mjs  补证预审 81 项验收（npm run verify:intake）
    └── package.json       Playwright 1.49.1
```
