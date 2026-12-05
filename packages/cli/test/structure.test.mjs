import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { distReadyOrLoud } from './dist-guard.mjs';

/*
 * CLI（packages/cli）结构守卫 —— 方案 docs/plans/2026-09-23-cli-structure.md §3 横切 W。
 *
 * 为什么 CLI 需要单独一套：框架侧的 `tests/architecture/layering.test.ts` 守的是
 * 「分层单向 + 无环」，而 CLI 是**扁平**的一堆文件（没有分层可守）。真正会坏的形状是：
 *  - W1：文件越长越大却没人察觉（dev.ts 长到 1148 行、长出一台隐式状态机，就是这么来的）；
 *  - W2/W3：下发浏览器的模块悄悄多一条**值导入** ⇒ 产物带 `import './dev-protocol.js'` ⇒
 *    浏览器取不到（STATIC 白名单没有它）⇒ 面板白屏，而 node 侧单测照样全绿
 *    （它们 import 的是 TS 源，不受白名单约束）。
 *  - W4：并排 A/B 的**状态与 DOM 必须同源** —— 面板无 jsdom 单测，只能在文本层守
 *    「清空 `state.compare` 必须走 `exitCompare()`」（评审实证：漏一次就留下张冠李戴的
 *    右栏与差异摘要）。详见该用例的注释。
 */

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const DIST_URL = new URL('../dist/', import.meta.url);

/** 下发浏览器的 CLI 自有模块（`inspector-routes.ts` 的 STATIC 白名单里、由页面 import 的那批） */
const BROWSER_MODULES = ['panel-logic', 'markdown'];

describe('CLI 结构守卫（W1 规模棘轮 / W2 产物零 import / W3 源码只 import type）', () => {
  // ---------- W1：规模棘轮（只许降不许升；2026-10-17 起每文件留 5% 缓冲）----------
  // **基线口径（2026-10-17 一次性调整，论证见 docs/plans/2026-10-17-cli-ratchet-headroom.md）**：
  //   基线 = `ceil(实测 × 1.05)`；缓冲合计 489 行（TOTAL 10049 vs 实测 9560）。
  //   为什么调整：此前基线 = 实测、余量 0 ⇒ 任何增行当场红，每次改代码都要顺手改基线。
  //   而「真腾余量」已被实证走不通：190 个导出里零死代码、201 个顶层函数里只有 1 组逐字
  //   重复（抽出来净减 5 行）、249 行 CSS 零死样式 ⇒ 可榨取空间本身约为零。
  // **纪律**：① 加功能先吃缓冲，不必立刻改基线；② 某文件缓冲吃满后只有两条路 —— 降回去
  //   （拆/删），或显式提基线并在 PR 里写理由；③ 缓冲**不许**再整体上调（下次调整须重新论证）。
  // 存量条目仍只能**往下**调（拆分真做完了才调）；新增文件**必须**在这里登记
  // （不登记 = 「每个文件都在表里」那条断言会红）。
  const LINE_BUDGET = {
    // 2026-10-05（dev 调试工作台档 B —— **新功能**）：1241 → 1452（+211）= 双栏 DOM +
    // 差异摘要区 + CSS + 渲染函数 + ⌘/Ctrl 点击交互。设计稿
    // `docs/plans/2026-10-05-dev-workbench.md`。
    // ⚠️ **这一笔的测试覆盖率为零**：面板是本仓**唯一没有单测**的复杂逻辑
    //（`panel-logic.ts` 头注写明「所有判断都走 panel-logic，那份有单测，这份没有」）⇒
    // 这里的渲染逻辑只有 `scripts/e2e-dev.ts` 间接兜。**如实标注，不假装已被验。**
    // 下一步若还要长这个文件，该做的是**把这 211 行的判断抽进 panel-logic**，不是再抬基线。
    // 2026-10-05（面板那211 行的**补债**，见下）：1452 → 1459（+7 = import 两行 +
    // 接线改写）。**判断本身被搬走了**（`compareView` / `diffSideLabel` /
    // `diffValueText` / `diffFetchErrorText` 四条进panel-logic，本文件只剩 DOM 接线）
    // ⇒ 净增的是「接线 + 注释」，而**可测的判定面积变大**。
    // 2026-10-05（**评审修复**）：1459 → 1477（+18）。三笔，**都是评审实证的缺陷**：
    //   +14 普通单击改走 `exitCompare()`（原先只清 `state.compare`、不复位 DOM ⇒ 右栏与
    //       差异摘要留在屏幕上而选中标记已消失，张冠李戴）+ 抽出 `resetCompareDom()`
    //       消掉三处逐字重复的复位序列 + 那一大段「为什么必须走 exitCompare」的注；
    //   +5 `refreshCompare` 的 `!res.ok` 分支不再 `continue`（静默留白）而是显式说
    //       「读不到这条 run 的调用树（可能已被淘汰）」；
    //   −1 删掉只写不读的 `state.diff` 字段（同批 3 处引用）与其承诺了不存在渲染的注释。
    // 2026-10-05（**A/B 闭环补最后一跳**）：1477 → 1493（+16）= 收尾帧 `onmessage` 里
    //   `autoPairTarget` 判定 + 自动进双栏 + 列表高亮跟着左栏走 + 一条说明用处的 notice。
    //   判定本身在 panel-logic（可单测），本文件只留接线。
    // 2026-11-12（**表格 + 把 Markdown 正文接进 trace 树**）：1493 → 1562（+69）。
    //   +29 `renderMarkdownInto` 的 table 分支（表头/表体/对齐类名，全走 createElement）；
    //   +12 `.md-table` 与 `.md-trace` 两组 CSS；+18 `traceTextBody`（宿主注入给 trace-view
    //   的正文渲染器，含它「为什么是注入、不是让 trace-view 自带解析器」的口径注）；
    //   +10 两处 `createTraceView(..., { textBody })` 接线与注释。判据仍在 markdown.ts（有单测），
    //   本文件只留渲染与接线。基线 = ceil(1562 × 1.05) = 1641。
    // 2026-11-12（**右栏三块都能折叠**，ref-panel-panes）：1562 → 1725（+163）。
    //   起因是用户实测的那张图：调用树 / 能力排行 / 回复三块挤在同一列，三块同时展开时
    //   调用树只剩十几行、回复只剩两段 —— 而之前两个下块的 38vh 是**写死**的，跟"只有一块要看"
    //   的常见情形正好相反。这一笔把高度改成三块分同一个剩余空间。
    //   +20 外壳（`#panes` + 三个 `.pane` + 标题栏按钮与 aria）+ 那段「高度是抢的」的注；
    //   +34 CSS（分高度的三条、标题栏、caret 走 CSS 生成内容、并排改挂在 `#pane-trace > .pane-body`、
    //       窄屏回到自然高度）；+55 折叠接线（`applyPane` 唯一写入口 / `persistPanes` /
    //       `setPaneMeta` / 三个点击接线 + 口径注）；+30 读数与显隐（`renderReply` 整块藏、
    //       `beginLiveRender` 复位、`renderLive` 与 `open` 写 meta、`renderMessage` 的 `clamp: false`）；
    //   +15 `#reply` 去掉外边距/上限 + 注释改口。
    //   ⚠️ 判决仍全在 `panel-logic.ts`（`traceMeta` / `summaryMeta` / `replyMeta`，带单测），
    //   本文件只留 DOM 接线 —— 与上一笔同一条分工，不新增"无单测的判断"。
    //   基线 = ceil(1725 × 1.05) = 1812。
    // 2026-11-12（**批次 A：面板说的每句话都得为真**）：1725 → 1763（+38）。
    //   +10 列表首行换成 prompt 摘要（`r.note.prompt` 首行 + 全文进 title）、
    //   +8 四态 tone（`stopReasonClass`）与第二行的收尾原因、
    //   +9 右栏标题带收尾原因、+6 回复从 `trace.note.finalText` 取回、+5 CSS（suspended 空心点、
    //   r2 也要省略号）。四块判据本身都在 `panel-logic.ts`（带单测），本文件仍是接线。
    //   基线 = ceil(1763 × 1.05) = 1852。
    // 2026-11-13（**批次 B/C：总账 + 检索 + 深链/重跑/导出 + 树工具条**）：1763 → 2062（+299）。
    //   +52 列表检索条（`#list-q` / `#list-abn` + CSS + 三条接线：input / Esc / 只看异常）
    //   +58 总账行（`#ledger` 的 DOM 与 CSS + `renderLedger` + `rerun` / `copy-run` 两个
    //       动作与它们的口径注）—— 判据全在 `panel-logic.ts` 的 `runLedger` / `rerunFromNote`
    //   +45 树工具条（`#tree-bar` 的 DOM 与 CSS + `applyTreeQuery` + Enter/Esc/`/` 接线）
    //   +25 时间轴开关（`TL_KEY` + `applyTimeline` + 与折叠态同一条「存不下就只活这次会话」）
    //   +40 `open()` 的深链写回、`openLatest(want)` 的「打不开要说」、`beginLiveRender` 清总账、
    //       `refreshCompare` 给第二棵树补 query
    //   +79 注释（每一处都写清「为什么不是另一种做法」：不改树结构、不自动跑、不堆历史）
    //   ⚠️ 本笔**没有新增判断**：四块判决都在 `panel-logic.ts`（带单测），这里仍是接线。
    //   基线 = ceil(2062 × 1.05) = 2166。
    'inspector-page.html': 2166,
    // 2026-09-23 A 阶段（抽纯判定 → dev-logic.ts）：1148 → 1133
    // 2026-09-23 B 阶段（显式状态机 → dev-machine.ts）：1133 → 1054
    // 2026-09-23 C 阶段（按职责切文件）：1054 → 776
    // （watch 件 → dev-watch.ts、子进程原语 → dev-child.ts；spawn/stop/restart 三个
    //   执行器读写机器状态，留在 dev.ts 接线层）
    // 2026-09-27 复核尾巴：776 → 779（+3，纯注释 —— pickFolder 的 pick-folder
    //   「纯标记效果」谜面注，见下方总量补账）
    'dev.ts': 818,
    // 2026-09-23（inspector 路由表拆分）：818 → 413。切走的 431 行去了
    // inspector-routes.ts；本文件只剩「服务」——监听 / 三道鉴权闸 / 应答原语 /
    // 公开类型（`DevHooks` 等）/ `HttpError`。那两个导出（`HttpError` / `startInspector`）
    // 是 `dev.ts` 与 `inspector.test.mjs` 的 dist 出口，不能动。
    'inspector.ts': 434,
    // 2026-09-23 新增（同上，**纯搬移**）：路由表（14 条路由各抽成命名函数）
    // + `RouteCtx` / `InspectorState` + `handleRoutes` 分发器 + 只被路由用到的件。
    // 2026-09-23 追加（面板卸载收口）：545 → 578（+33）= **15 条**路由 ——
    // 新增 `POST /api/fs/pick/cancel`（面板 `pagehide` beacon 打它）+ `PICK_CANCEL_PATH`。
    // 2026-10-05（档 B，**新功能**）：578 → 688（+110）= `handleRunCompare`（并排 A/B
    // 端点）+ `normalizeForDiff`。⚠️ 后者是**一笔自认的债**：它存在只因 `diffTraces` 的
    // `pushAttrDiffs` / `pushEventDiffs` 不接受 `undefined`，而 `diff.ts` 是
    // `src/engine/trace-diff.ts` 的**逐字同形移植副本** ⇒ 根治必须框架侧一起改
    // （`?? {}` / `?? []`），那属`src/` 语义变更、要走 spec §10。本次取「消费侧归一化」
    // 的零核心改动解 —— 如实记债，不假装它是必要开销。
    // 2026-10-16（`agentia view`）：688 → 695（+7）。全是 STATIC 白名单加 `trace-view.bundle.js`
    //   一项 + 「它不是页面 import 的、为什么仍要批」的注 —— 因为 copy-assets 整树拷
    //   trace-view 的 dist，而 W5 要求 dist/inspector 与白名单双向相等（防拆模块后 404 白屏）。
    //   基线 = ceil(695 × 1.05) = 730（前值 723 = ceil(688 × 1.05)，本笔 +7）。
    'inspector-routes.ts': 730,
    // 2026-10-05（档 B，**新功能**）：578 → 671（+93= 96 −3，biome 把 `comparability`
    // 的签名收成单行）= `toggleCompare` / `COMPARE_MAX` / `capsKey` / `comparability`
    // + 各自的口径注。**这一档的实质全在这里**（纯判定、可单测）。
    // 2026-10-05（**补债**：把面板里的判断搬进来）：671 → 735（+64）=
    //   `compareView`（三态视图判定）/ `diffSideLabel`（缺侧标签）/ `diffValueText`（差异取值）
    //   / `diffFetchErrorText`（失败文案）+ 各自的「判错会怎样」注。
    //   这四条原先长在 `inspector-page.html` 里**没有任何单测**（面板是本仓唯一
    //   没单测的复杂逻辑）⇒ 搬进来之后它们进了 `panel-logic.test.mjs` 的射程。
    //   净增 64 里大头是「为什么」的注释（判错的后果比函数体长，这是本仓记账惯例）。
    // 2026-10-05（A/B 闭环补最后一跳）：735 → 763（+28）= `autoPairTarget`（新 run 收尾
    //   在 **picking 态**时自动补第二条，把「改 prompt → 重跑 → 对照」从三步收成两步）
    //   + 它的判据注（为什么空选择/已选两条/同一 id 都**不**配对：前两者是替用户决定、
    //   挤掉刚选的那条）。**+28 里 22 行是注** —— 判据只有 3 行。
    // 2026-11-12（**三块折叠的标题栏读数**，ref-panel-panes）：763 → 818（+55）=
    //   `fmtCount`（千位折 k，整千不留 `.0`）+ `traceMeta` / `summaryMeta` / `replyMeta`
    //   三条**纯格式化**（不量 DOM、不读时钟、不看窗口 ⇒ 进得了单测），以及它们为什么这样写的注：
    //   「收起不等于失明」（折叠后标题栏是那块唯一的可见内容，所以数字必须准）、
    //   「失败数只在真有人失败时出现」（恒挂 0 失败等于噪声）、
    //   「行数复用 `collapseDecision`」（两处口径不一致最难查）。
    //   面板那边只负责把返回值写进 textContent。基线 = ceil(818 × 1.05) = 859。
    // 2026-11-12（**批次 A：终态判别单源 + 对话 join 修数据形状**）：818 → 893（+75）。
    //   +55 `StopClass` + `stopReasonClass` + `STOP_REASON_TEXT`（14 个成员的短语表）+
    //       `stopReasonText` —— 十四条 stop reason 分类**只在这一处**，页面里连
    //       `r.stopReason === 'aborted'` 这种单值比较都不许留（`inspector.test.mjs` 的接线
    //       守卫会红）。`suspended` 第一次有了独立一态：它的 trace 状态是 ok，旧代码把它画成
    //       「正常跑完」的蓝点，而那一轮其实挂着等人。
    //   +12 `ConversationRunLike.prompt` → `note.prompt`（**修 bug**）：生产形状里从来没有
    //       顶层 prompt，失败轮 / 中止轮因此一轮都 join 不出来，而单测喂的正是那个不存在的
    //       形状 —— 注释把这段写清楚了，免得下次又照着测试写生产。
    //   +8 `runDoneNotice` 的三分类改用 `stopReasonClass`，并给 suspended 一条自己的文案。
    //   基线 = ceil(893 × 1.05) = 938。
    // 2026-11-13（**批次 B：总账 + 检索 + 深链/重跑**）：893 → 1115（+222）=
    //   +72 `runLedger` + `LedgerTraceLike` / `LedgerItem`：轮次 / 工具 / 失败 / in-out /
    //       cache 命中率 / 成本（带预算上限）/ 模型。三条口径写在注里：分母含缓存写
    //       （只除输入会把「刚写了一大块缓存」的那次显示成 100%）、缺字段整项不出现
    //       （「没有单价表」不是「花了 0 元」）、轮次与工具数从 span / 事件里数
    //       （`AgentRunResult.iterations` 不在 trace 上）。
    //   +55 `matchRunQuery` / `filterRuns`：关键词 **且** 「只看异常」。「异常」包含挂起的
    //       run（它的 trace 状态是 ok —— 只过滤 ok=false 会漏掉最该回看的那一类），
    //       并搜收尾原因的**中文短语**（用户打「预算」时数据里存的是 `budget_exceeded`）。
    //   +60 `runIdFromSearch` / `rerunFromNote`：深链解析（手改坏的 URL 不白屏）、
    //       重跑回填（过滤失效能力、空集回落全量 —— `[]` 是框架侧的纯陷阱值）。
    //   +35 注释与口径。
    //   基线 = ceil(1115 × 1.05) = 1171。
    'panel-logic.ts': 1182,
    // 2026-10-05（档 A，**新功能**）：547 → 599（+52）= `registerJsonlSink()`（含它自己
    // 的三条纪律 + 「两个导出都要，缺一不可」那条实测坑）+ `main()` 里一行调用。
    'dev-runner.ts': 629,
    'diff.ts': 466,
    // 2026-10-13（D2 守卫射程 —— **缺陷修复前置**：CLI 两份 tsconfig 开
    //   exactOptionalPropertyTypes，见 spec §10 2026-10-13 ref-reject-static-methods）：389 → 390（+1 =
    //   harvestEvalCase 调用点的条件展开（公共入参纪律：签名不动）替换直传 `messages`）。
    // 2026-10-21（review 修复：接 opt-in 的 assistant 文本）：实测 390 → 416（+26）。
    //   `harvest` 原先把「trace 不记 assistant 文本」当既定事实写死占位，而框架早有
    //   `traceContent: 'full'` 这条缝（R8-P3a，turn.ts 写 `output.text`，export.ts 已接）
    //   ⇒ 开了开关的用户付了体积与脱敏代价，产出的用例仍然跑不起来（+26 = 读 `output.text`
    //   的取用函数 + 纯 tool_use 回合不补占位的判据 + 两档头注的条件文案 + `attributes`
    //   类型字段）。基线 = ceil(416 × 1.05) = 437。
    'harvest.ts': 437,
    // 2026-10-05（档 A，**新功能**）：323 → 337（+14）= `TRACE_LOG_REL` 常量 + 它的
    // 「为什么」注（含「只增不减」这个代价的如实标注）。**只是数据，零行为。**
    'dev-protocol.ts': 354,
    // 2026-11-12（**补表格 + 丢 HTML 注释 + 判据 `looksLikeMarkdown`**）：296 → 453（+157）。
    //   +58 表格（`TABLE_SEP` 判据、`splitRow` 含 `\|` 转义、`alignOf`、`isTableStart`、表体扫描）；
    //   +30 `stripComments`（可跨行，靠 state 携带「还没闭合」）；
    //   +34 `looksLikeMarkdown`（给宿主判「值不值得按 Markdown 渲染」，宁漏不错）；
    //   +35 头注与各处口径注（原来那句「不做表格」是**错的判断**，改它得把理由留下）。
    //   基线 = ceil(453 × 1.05) = 476。
    'markdown.ts': 476,
    // 2026-10-09（脚手架服务入口 start:server）：259 → 271（+12 = serverTs accessor +
    //   它的口径注「无条件生成 / 不许旁路 createApp」）
    // 2026-10-09 同日（脚手架默认入口翻成服务 —— **默认值翻转**，不是新功能）：271 → 280（+9）。
    //   改：mainTs 的口径注整段重写成「默认入口 = HTTP 服务」；增：batchTs accessor + 它的口径注、
    //   projectPackageJson 多一条「start / start:prod 同物」的注。
    //   ⚠️ serverTs **收敛成了** mainTs（同一个函数名换了模板），不是删了一个 accessor ——
    //   所以本表条目数不变。见 docs/plans/2026-10-09-scaffold-default-service.md。
    'templates.ts': 294,
    // 2026-10-16（脚手架可观测缺口，**新检查**，见 spec §10 2026-10-16
    //   ref-scaffold-observability-gap）：213 → 258（+45）。两笔：① `src/app.ts` 未配
    //   `sinks` ⇒ 警告（+18，含「注释掉的不算接上」那条判据注）；② 项目内 `AGENTS.md`
    //   的版本标记比对（+27，无标记 / 不同版 / 同版三条分支 + 各自的「为什么必须说」注）。
    //   ⚠️ 两笔都是**纯体检**（不改任何文件），行为断言在 `add-doctor.test.mjs` 各 3 条
    //   （含「注释掉的 sinks 仍算未接」这一条反向），做过变异验证。
    'doctor.ts': 271,
    // 2026-09-27（R8-P3b `agentia export` 命令注册）：206 → 219（+13 = import/帮助表/
    //   USAGE 表/分发分支，全是接线；新命令的本体在 export.ts）
    // 2026-10-16（CLI 版本读法**抽成单源**）：219 → 202（−17）。`readCliVersion` 搬到
    //   `version.ts`（create 写版本标记、doctor 要比对，三处各读一次就会漂）⇒ 本文件
    //   −18 行（函数体 + 它的「为什么不存常量」注）+ 1 行 import。**净减，不抬价。**
    // 2026-10-16 同日（`agentia view` 命令注册）：202 → 216（+14）。全是接线：
    //   import 1 + 帮助表 4（命令一行 + flag 说明两行）+ SUB_USAGE 1 + 分发分支 7（含注 1）。
    //   命令本体在 view.ts —— 与既有 report / harvest / diff / export 同款分工。
    //   基线 = ceil(216 × 1.05) = 227（口径见 §10 2026-10-17 ref-ratchet-headroom）；
    //   前值 213 = ceil(202 × 1.05)，故本笔基线 +14。
    // 2026-11-05（agentia manifest）：真实装配 + 契约 JSON；cli 233 行，基线 245。
    'cli.ts': 245,
    'manifest.ts': 27,
    'manifest-runner.ts': 30,
    'native-pick.ts': 208,
    // 2026-10-12（**G6 会话 / 任务维度 —— 新功能**，设计稿
    //   `docs/plans/2026-10-12-observability-g6-g7-g8.md` §2）：194 → 339（+145）。
    //   实测构成（`git diff -U0` 数出来的，不是估的）：新增 150 行、改写掉 5 行 ⇒ 净 +145；
    //   新增的 150 行里 **55 行是注释或空行、95 行是代码**。
    //   ⚠️ 比设计稿估的「+60~90」**超了**。超出的是两处，都不打算省：
    //     ① `runCostUsd` 那段（含 7 行注）—— 它记的是**对设计稿的一处修正**：口径从
    //        「能力行 `costUsd` 相加」改成 `totalUsage.costEstimate`，因为前者在
    //        `@SubAgent` 套 `@Skill` 时会**重复计数**（capability span 的 usage 是子孙
    //        `llm.turn` 的聚合）。这类「为什么不用设计稿那个写法」的注删不得。
    //     ② `pad` 改成按**显示宽度**补齐（+10）—— `(无会话)` 是没配会话时的**唯一**一行，
    //        字符串长度补齐会把整张表右推 3 格。**纯展示、零行为**，但它是新表的第一印象。
    // 2026-10-12（同日 ⑧：append-only 导出按 traceId 去重 —— **缺陷修复**，中危）：
    //   339 → 366（+27）。构成：文件头注 +4（为什么去重）、去重块本体 +21（注释 10 行 —
    //   「为什么取最后一行 / 为什么是 traceId 不是 taskId」删不得，见 spec §10 当日 ⑧）、
    //   ReportJson.runs 注 +1、解析处注改写 +1。决策与依据见 docs/spec.md §10 2026-10-12 ref-report-dedupe-traceid。
    'report.ts': 385,
    // 2026-10-09（脚手架服务入口 start:server）：140 → 146（+6 = import + write 一行 +
    //   后续步骤文案两行 + serverTs 的接线注 —— `serverTs` 同批改名成 `mainTs`，见上一条）
    // 2026-10-09 同日（默认入口翻成服务）：146 → 148（+2 = 写出那两行的注释改写 +
    //   后续步骤文案多一行「跑一次就退出的批处理」）。新模板本体在
    //   templates/src/{main,batch}.ts，不在这个棘轮面内（归 tsconfig.templates.json
    //   与 templates.test.mjs 的形状断言照看）。
    // 2026-10-16（写 `AGENTS.md` 时插一行版本标记 —— **新行为**，同一条决策）：148 → 155（+7
    //   = 1 行 `write` 改写 + 6 行「为什么必须带标记」的注：这份是快照、CLI 没有任何命令
    //   会更新它，而 AI 正是照它写代码）。本体（标记格式与匹配正则）在 `version.ts`。
    'create.ts': 163,
    // 2026-10-27（create --minimal 独立生成模块）：新文件登记，避免完整模板入口继续膨胀。
    'create-minimal.ts': 65,
    'dev-logic.ts': 61, // 2026-09-23 A 阶段新增（server 侧纯判定，单源化后注释只留一份）
    // 2026-09-23 B 阶段新增（显式状态机：类型 + update 纯函数；零副作用零 node:* import）
    // 2026-09-27 复核尾巴：703 → 708（+5，纯注释 —— abort-grace-expired 的相位弱化边界注）
    'dev-machine.ts': 744,
    // 2026-09-23 C 阶段新增（自 dev.ts 纯搬移；dev.ts 保留 re-export 守住 dist/dev.js 出口）
    'dev-watch.ts': 236,
    // 2026-11-13 新增（**新文件**，实测 145；基线 ceil(145×1.05) = 153）。
    //   为什么值得单独一个文件：`dev-runner.ts` 被 import 就会 `void main()`（它是子进程入口），
    //   逻辑放那儿一行都测不动 —— 而「两个 dev 实例往同一份 traces 追加」这件事必须能单测
    //   （`test/dev-lock.test.mjs` 7 条，判据全部注入 pid / isAlive，不碰真实进程表）。
    'dev-lock.ts': 153,
    // 2026-09-26：82 → 112（+30）—— `killPlanFor` + `KillPlan` 判别联合 + 「为什么必须抽」的注释，
    // 见下方总量补账。
    'dev-child.ts': 118,
    'registry.ts': 98,
    'generate.ts': 87,
    'inspector-sink.ts': 79,
    // 2026-09-27 R8-P3b 新增：`agentia export`（trace → 训练数据 JSONL）。
    // 框架侧生成器（src/eval/export.ts）的去类型移植副本 + CLI 薄壳（过滤/落盘），
    // 逐字对拍守护在 test/export.test.mjs（同 harvest/diff 模式）
    // 2026-09-27（R8 评审 ⑨⑩⑪⑫ 修复 —— **行为变更**，不是搬移）：298 → 330（+32）。
    //   与框架侧 src/eval/export.ts 的 +31 同源：那条是**生成器本体**、这条是它的移植副本，
    //   两侧必须逐字对拍，所以不能只在一侧抽件（抽了就散了）。净增 = 两条收尾判据
    //   （正文缺席合取 / no-final-assistant）+ stdout 汇总 + 「为什么这么判」的注释。
    'export.ts': 347,
    'add.ts': 76,
    'npm-bin.ts': 62,
    'layout.ts': 54,
    // 2026-10-16 新增（同批决策 ref-scaffold-observability-gap）：**36 行 = 版本读法单源**。
    //   三处共用（`--version` / `create` 写标记 / `doctor` 比对标记），抽出来就是为了让
    //   「当前 CLI 是哪一版」只有一种读法 —— 三处各读一次就会漂，而漂移的表现是
    //   doctor **永远说「版本一致」**（假绿）。净增里 22 行是注（为什么读文件不存常量、
    //   为什么需要版本标记），本体 14 行。
    'version.ts': 38,
    // 2026-10-16 新增（ref-view-single-file-html）：**142 行 = trace 脱敏的纯函数版**。
    //   它是 `examples/observability` 那份 `redactSink` 的去类型移植（CLI 零运行时依赖，
    //   不能 import examples），**正文逐行同形**由 view.test.mjs 的源码级对拍守着 ——
    //   所以这里的行数基本不由我们决定：那边改了这边就得跟。142 行里约 95 行是注
    //   （为什么脱敏不在框架内、两档机制的区别、best-effort 的边界），本体 ~47 行。
    //   为什么不并进 view.ts：它是可单独复用的纯函数（别的产物出口迟早也要），
    //   且与 examples 的对拍需要一个明确的「这一块就是移植副本」的边界。
    //   基线 = ceil(142 × 1.05) = 150（口径见 §10 2026-10-17 ref-ratchet-headroom）。
    'redact.ts': 150,
    // 2026-10-16 新增（ref-view-single-file-html）：**337 行 = `agentia view` 命令本体**。
    //   构成：~110 行注（形态三条硬约束 / 为什么选单文件 / 为什么默认脱敏）+ ~70 行
    //   HTML 模板（页面骨架 + 启动脚本）+ ~90 行参数解析与解析/去重/截断/体积兜底
    //   + ~40 行产物拼装与安全处理（转义 `<`、`export` 剥离、esc）。
    //   ⚠️ 其中 HTML 模板那段**还会长**（多条 trace 的切换、能力排行表都要加）——
    //   若它继续膨胀，下一步该做的是把模板搬到 `src/view-page.html`（与
    //   `inspector-page.html` 同款：HTML 归 HTML、TS 归 TS），而不是继续往模板串里堆。
    //   基线 = ceil(337 × 1.05) = 354（口径见 §10 2026-10-17 ref-ratchet-headroom）。
    //   ⚠️ 337 是 `biome check --write` 折行长行之后的数（登记时 332）—— 折行也算行，如实记。
    //  2026-10-21（review 修复，**零新能力**）：实测 337 → 386（+49）。四笔都是修既有行为：
    //   · +20  `--limit` 改取**最近** N 条（落盘只增不减，最新在末尾）+ 新增 `--head`：
    //          判据/文案方向（`rangeWord`）/字节兜底也按同一端保留，外加「取哪一端由落盘形态
    //          决定」那段口径注 —— 原来取最早 N 条，长跑 dev 环里「想复盘刚才那次」拿到的是
    //          今早第一批（P1，实测 4 行文件 --limit 2 出 t1-old/t2，最新 t3 不在页里）。
    //   · +12  产物落点避开点目录（`.agentia/traces.jsonl` → 上跳到可见目录）+ 禁止把产物写回
    //          输入文件 + 覆盖既有文件时 stdout 出声（**不是** `--force`：HTML 是派生物，重跑是
    //          常态；harvest 的 `--force` 是因为产物里有人工改过的断言，两者不同）。
    //   ·  +9  `--open` 在 Windows 走 `cmd /c start "" <file>`（`start` 是 cmd 内建命令，
    //          直接 spawn 必 ENOENT；空串是窗口标题占位，缺了它带空格的路径什么也不打开）。
    //   ·  +7  `stripExports` 增查残留 `import`（原只查 `export`）+ 注释说明构建期还有一道闸。
    //  基线 = ceil(386 × 1.05) = 406（口径见 §10 2026-10-17 ref-ratchet-headroom）。
    'view.ts': 406,
  };
  // 2026-09-23 实测总行数（`wc -l packages/cli/src/*`，wc 的计数 = 换行数）。
  // A 阶段后实测仍恰好 7410：dev.ts 1148→1133、新增 dev-logic 58，差额由同期
  // panel-logic 的收窄（578→535）吸收 —— 棘轮不抬。
  // ⚠️ B 阶段（2026-09-23）**抬了一次总量**：7410 → 8034。状态机文件的类型声明 +
  //   迁移规则注释（DevEventIn / DevEffect 两个判别联合）是净新增，而 dev.ts 里的
  //   watch / killTree / spawn 接线件要等 C 阶段才切出去 —— 方案 §3 B 预估的
  //   「dev.ts ~300 行 + dev-machine ~200 行」是 **B+C 做完之后**的形状。C 阶段
  //   拆分时必须把总量压回去（届时本条注释与基线一起调）。
  // C 阶段（2026-09-23）落账：8034 → 8062。B 注释里「C 阶段压回去」的承诺**只兑现了
  //   一半**：dev.ts 1054 → 776（watch 件与子进程原语各归各家），但总量**压不回 7410**
  //   —— 纯搬移的净增是 +28 行（两个新文件的头部注释 + import/re-export 行；搬走的
  //   「为什么」注释随代码走、行数原样带走），而 B 抬上来的 624 行里大头是
  //   dev-machine.ts 的类型与迁移注释本体，不是待切走的接线件。再往下降只能靠删注释
  //   或真删行为，都不是「纯搬移」该做的事 —— 如实记 8062，不留谎。
  // 补账（2026-09-23）：8062 → 8102（+40）。`inspector-page.html` 已经 import 了
  //   `filterSelected` / `formatToolSources` / `chatViewVisible` / `turnKey` 四个名字、
  //   `panel-logic.test.mjs` 也逐条钉了它们的行为，但 `panel-logic.ts` 里**没有实现** ——
  //   当时的工作区是**面板白屏**状态（浏览器 import 一个不存在的导出 = 整块模块求值失败）。
  //   这 40 行不是新功能，是把页面与测试**已经欠着**的东西补上；不补则面板起不来。
  //   `panel-logic.ts` 的单文件基线**没有为它抬价**（575 ≤ 578，走原基线）。
  // 补账（2026-09-23，inspector 路由表拆分）：8102 → 8242（+140）。
  //   搬移本身只带走 431 行，净增的 140 行**全是新文件的结构开销**，逐项：
  //     +21  inspector-routes.ts 头注（切分口径 / 依赖方向 / 为什么不是换 HTTP 框架）
  //     +15  import 块（原文件那批 import 要按「谁用谁引」在两个文件间重分）
  //     +14  InspectorState（4 个集合收成一个对象，好在 ctx 里整体传递）
  //     +30  RouteCtx（每请求一份的上下文；字段 = 原来闭包捕获的那批）
  //     +25  handleRoutes 分发器（原来是 handler 里一串 if，现在是「路径 → 命名 handler」）
  //      +9  14 个 handler 的函数签名与分隔空行
  //     +26  inspector.ts 侧：baseCtx 注入面 + state 对象化 + 解释「为什么切」的注释
  //   与 B / C 两次抬价的理由同类：**净增是注释与类型声明本体，不是待搬走的代码**。
  //   再往下降只能删注释或删行为 —— 都不是「纯搬移」该做的事，如实记 8242。
  // 补账（2026-09-23，面板卸载收口 —— **行为变更**，不是搬移）：8242 → 8290（+48）。
  //   +33  inspector-routes.ts：`PICK_CANCEL_PATH` 常量（含为什么必须有它那条实测记录）
  //       + `handleFsPickCancel`（403 闸 / 幂等 / 注释）+ 路由表那一行 + 两行顺序说明
  //   +15  inspector-page.html：`pagehide` → `sendBeacon` 的接线与它为什么不能只靠连接断开
  //   这一笔与前面几笔不同：**前几笔是「同一批代码换位置」，这一笔是真新增行为**。
  // 补账（2026-09-26，`killTree` 的平台分派可测化）：8290 → 8320（+30，全在 dev-child.ts）。
  //   这一笔与前几笔类别不同：**不是搬移、也不是新功能**，是把一条**测试够不着的平台分支**
  //   （win32 的 `taskkill /T /F` —— 它直接读 `process.platform`，于是 CI（ubuntu）与
  //   macOS 的 POSIX 分支都走不到它）变成可注入的纯函数 `killPlanFor(platform, pid, signal)`。
  //   净增 = 判别联合的类型声明 + 计划函数本体 + 「为什么必须抽」的注释；
  //   换来的是三平台分支各有用例（`packages/cli/test/dev-child.test.mjs`）。
  // 补账（2026-09-27，复核尾巴 —— **纯注释**，零行为变更）：8320 → 8328（+8）。
  //   +5  dev-machine.ts：abort-grace-expired 的相位弱化边界（相位随 restart 效果发出
  //       就落 idle、不等 stopChild 真停，以及为什么当前不可达）—— 评审建议级
  //   +3  dev.ts：pickFolder 的「pick-folder 是纯标记效果」谜面注 —— 评审建议级
  // 补账（2026-09-27，R8-P3b `agentia export` —— **新功能**，不是搬移）：8328 → 8639（+311）。
  //   +298  export.ts（新文件）：框架侧 src/eval/export.ts 的去类型移植副本 + CLI 薄壳
  //       （--out / --ok-only / --min-score 过滤与报错），逐字对拍守护在 test/export.test.mjs
  //   +13   cli.ts：命令注册接线（import / 帮助表 / USAGE 表 / 分发分支）
  // 补账（2026-09-27，R8 评审 ⑨⑩⑪⑫ 修复 —— **行为变更**，不是搬移）：8639 → 8671（+32）。
  //   全部落在 export.ts（见上方单文件基线的说明）——「CLI 移植副本与框架侧逐字对拍」
  //   这条不变量决定了这个涨幅不能靠抽件摊掉：两侧同增是**设计**，不是失守。
  // 补账（2026-10-05，dev 调试工作台档 A + 档 B —— **新功能**）：8671 → 9154（+483）。
  // 五笔逐项（与上面各文件的补账注一一对应，此处不重复解释）：
  //     +14   dev-protocol.ts      `TRACE_LOG_REL` 常量 +注（只是数据，零行为）
  //     +52   dev-runner.ts        `registerJsonlSink()` + `main()` 一行调用
  //    +110   inspector-routes.ts  `handleRunCompare` + `normalizeForDiff`（后者是自认的债）
  //     +93   panel-logic.ts       `toggleCompare` / `COMPARE_MAX` / `capsKey` / `comparability`（biome 格式化 −3）
  //    +211   inspector-page.html  双栏 DOM + 摘要区 + CSS + 渲染 + ⌘/Ctrl 交互
  //   ─────
  //    +483   五笔之和；实测总量 +486（差 3 = `dev-machine.ts` 等未动文件在同批的净变化，
  //           以 `TOTAL_BUDGET` 的实测值为准，逐文件基线见上）
  //⚠️ 上行那句「差 3」的成因**没有逐行核过**，故只作备注、不当结论 —— 记账纪律与
  //  §2「数字会腐烂，能现算的别信这里写的」同源：总量以断言实测为准。
  //
  // ⚠️ **这一笔的性质与前面十笔都不同，必须说清**：前面那些是「纯搬移的净增是结构开销」
  // 或「纯注释」，本笔是**真新功能**，且其中 **211 行（面板）+ 110 行（路由）此前无单测**
  // —— 守卫覆盖到的是**基线数字本身**，不是这批新行为。真正的行为断言在
  // `test/inspector.test.mjs`（compare 路由三态：顺序 / 可比性 / 归一化）与
  // `test/panel-logic.test.mjs`（判据六条），两者都做过**变异反向验证**。
  //
  // 补账（同日，**补债**：把面板里的判断搬进 panel-logic）：9154 → 9225（+71）。
  // 两笔：panel-logic +64（四条新纯判定，详见该文件的补账注）、inspector-page.html +7
  // （import 两行 + 接线改写；**判断本身是搬走的**，净增里大头是接线与注释）。
  // ⚠️ 这一笔**不是**「零测试覆盖的新功能」，而是**把已有行为从无测试区搬进有测试区**
  // —— 与上一笔性质相反，两笔都留着才看得出这笔的分量。上行「面板 211 行仍是覆盖缺口」
  // 那句**在同日已部分兑现**（四条判断搬出来了；纯 DOM 接线仍未覆盖，如实保留该句）。
  //
  // 补账（同批，**评审修复**）：9225 → 9243（+18，**全在 `inspector-page.html`**）。
  // 三笔都是评审实证的**缺陷**，不是新功能：① 普通单击不复位 DOM（那次评审里唯一
  // 用户可见的一个）；② `refreshCompare` 读不到 trace 时静默留白；③ 删只写不读的
  // `state.diff`。⚠️ ① 的修复**顺带补了文本层守卫 W4**（`state.compare = []` 只许在
  // `exitCompare` 里）—— 面板无 jsdom 单测，这 +18 里**真正被自动验证的只有 W4
  // 覆盖的那个形态**；其余两笔的验证仍是「读代码 + e2e-dev 兜端到端」，如实标注。
  //
  // 补账（同批，**A/B 闭环补最后一跳**）：9243 → 9287（+44 = panel-logic +28 +
  // inspector-page.html +16）。**新功能，但很小**：一个纯判定（3 行）+ 一处接线。
  // ⚠️ 与上一笔的分野：那条 +18 修的是**缺陷**，这笔加的是**承诺兑现**（设计稿 §0 说
  // 「改一句 prompt 就能立刻重跑对照」，原先要手动 ⌘ 点两条）。判据 `autoPairTarget`
  // 有单测（6 个断言）且做过变异验证（把 `length !== 1` 改成 `!== 2` ⇒ 红）。
  // 补账（2026-10-09，脚手架服务入口 start:server —— **新功能**）：9287 → 9305（+18）。
  //   两笔：templates.ts +12（serverTs accessor —— 即今日的 `mainTs`，同批改的名；+ 口径注）、
  //   create.ts +6（接线 + 文案）。新模板本体当时在 templates/src/server.ts（87 行），
  //   不在这个棘轮面内（它归 tsconfig.templates.json 与 templates.test.mjs 的形状断言照看）。
  //   ⚠️ 路径与函数名都已随下面那笔改名（`server.ts` → `main.ts`、`serverTs` → `mainTs`），
  //   此处保留旧名只为对齐当时的提交。
  // 补账（2026-10-09 同日，脚手架默认入口翻成服务 —— **默认值翻转**）：9305 → 9316（+11 =
  //   templates.ts +9 + create.ts +2，两处都在**原位**改了数值并各自写明组成）。
  //   ⚠️ 本笔的性质：**不是新功能** —— HTTP 宿主与批处理两个入口此前都在（#224 刚落的），
  //   这一笔翻的是「哪一个才叫 `npm start`」。之所以还是要补账：棘轮管的是行数，不是功能。
  // 补账（2026-10-12，G6 会话 / 任务维度 —— **新功能**）：9316 → 9461（+145，**全在
  //   `report.ts`**，逐块与「为什么超了设计稿估算」见上方该文件的基线条目）。
  //   ⚠️ 本笔与「纯搬移」「纯注释」那几笔不同：是**真新增行为**，且带 6 条新用例
  //   （`report.test.mjs`：归组 / 无会话桶 / task 回退键 / 降序 / 成功数为 0 ⇒ `-` 的
  //   **反向断言** / 成本读不出 ⇒ `-`），四条变异体各自咬住了预期的那一条。
  // 补账（2026-10-12 同日 ⑧，append-only 导出按 traceId 去重 —— **缺陷修复**）：
  //   9461 → 9488（+27，**全在 `report.ts`**，逐块构成见上方该文件的基线条目）。
  //   带 2 条新用例（去重 / 分组键优先级），两条变异各自咬住预期的那一条。
  // 补账（2026-10-13，D2 守卫射程 —— CLI 开 exactOptionalPropertyTypes 的连带）：
  //   9488 → 9489（+1，**全在 `harvest.ts`**，构成见上方该文件的基线条目）。
  //   同批改的是 diff.ts / export.ts 的类型标注（对齐框架侧 `| undefined`），行数不变。
  // 补账（2026-10-16，脚手架可观测缺口 —— **新行为 + 单源抽取**）：9489 → 9560（+71）。
  // 四笔（与上方各文件的补账注一一对应，此处不重复解释）：
  //     +45   doctor.ts     两条新体检（未配 sinks / AGENTS.md 版本漂移）
  //     −17   cli.ts        `readCliVersion` 搬走（本笔是**减**，不是加）
  //      +7   create.ts     写 AGENTS.md 时插版本标记
  //     +36   version.ts    新文件：版本读法 + 标记格式 + 匹配正则（单源）
  //   ─────
  //     +71   四笔之和，与实测总量一致（现算 9560，见下方断言）
  // ⚠️ 本笔的性质：**不是纯搬移也不是纯注释**，是真新增体检行为；但它换掉的是一类
  //   「缝在那儿、没人接 ⇒ 无报错」的静默失效（trace 没出口 / AI 说明过期），
  //   且每条都有用例 + 变异验证（`add-doctor.test.mjs` 共 6 条）。
  // 补账（2026-10-16 同日，`agentia view` —— **新命令**）：基线之和 10049 → 10574（+525）。
  // ⚠️ 两个数分行记，别只读一个（§10 2026-10-17 ref-ratchet-headroom 之后基线自带
  //   5% 缓冲，两数必然不等）：
  //   · **实测总行数** 9560 → **10060**（真新增 500 行）；
  //   · **基线之和** 10049 → **10574**（+525 = 四笔基线增量，每笔都含 5% 缓冲）。
  // 四笔（与上方各文件的补账注一一对应，此处不重复解释）：
  //     +14   cli.ts               202 → 216 实测；基线 213 → 227
  //     +7    inspector-routes.ts  688 → 695 实测；基线 723 → 730
  //    +150   redact.ts            新文件（实测 142；基线 ceil(142×1.05)）
  //    +354   view.ts              新文件（实测 337；基线 ceil(337×1.05)）
  //   ─────
  //    +525   四笔基线增量之和，与新的基线之和一致（现算 10574，见下方断言）
  // ⚠️ 本笔是这轮最大的一次抬价，性质要说清：它**不是**给既有命令加分支，而是补一条
  //   此前完全没有的能力（落盘 trace 的可视化出口 —— 设计稿
  //   `docs/plans/2026-10-16-trace-view-local-file.md`，业界已收敛到「单文件 HTML」这一形态）。
  //   抬价买的是：零外链产物（`--open` 即看 / 转发即完整）+ 默认脱敏 + 防 `</script>` 注入，
  //   三条各有用例与变异体（view.test.mjs 15 条，变异 5 条各自咬住预期的那一条）。
  // 补账（2026-10-21，review 修复）：基线之和 10574 → **10653**（+79），实测总行数 10060 → **10135**（+75）。
  // 两笔（都是**修复**，不是新能力；明细见上方各自文件的补账注）：
  //    +52   view.ts      实测 337 → 386；基线 354 → 406
  //    +27   harvest.ts   实测 390 → 416；基线 410 → 437
  //   ─────
  //    +79   两笔基线增量，与新的基线之和一致（现算 10653，见下方断言）
  // 2026-11-05：manifest 两个新件 + cli 接线，基线增量 27+30+18=75。
  // 补账（2026-11-12，批次 A「面板说的每句话都得为真」）：10728 → 10862（+134，与实测同值）。
  // 五笔（前两项抬了各自基线，后三项的增量仍在各自余额内消化，故只出现在这里）：
  //     +38  inspector-page.html  列表首行换 prompt / 四态 tone / 标题带收尾原因 / 回复取回
  //     +75  panel-logic.ts        StopClass + 短语表 + 对话 join 的数据形状修正
  //      +9  dev-protocol.ts       RunNote.finalText（回复唯一的存档点）
  //      +3  dev-machine.ts        run-done 把 finalText 一起落账
  //      +3  inspector-routes.ts   /api/runs/:id 带上 note
  //   ─────
  //    +128  逐文件之和；实测 +134（差 6 = 三处 import 与注释的零碎，同批净变化）
  // ⚠️ 本笔**没有新增文件、也没有给既有命令加分支**：改的全是「面板在说谎」的那几处
  //   （回复会消失、失败轮进不了对话、根 span 事件全丢、每条 run 都叫 agent.run、
  //   13 种收尾只呈现 3 种）。判据在 panel-logic 侧带单测，接线侧由 inspector.test.mjs 的
  //   `stopReasonClass(` 与 `trace.note.finalText` 两条断言钉住。
  // 2026-11-13（批次 B/C，**看板骨架**）：10862 → 11383（+521）=
  //     +299  inspector-page.html  列表检索 / 总账行 / 树工具条 / 深链 / 重跑 / 导出
  //     +222  panel-logic.ts       runLedger / filterRuns / runIdFromSearch / rerunFromNote
  //   （逐文件之和即实测总量 —— 本笔没有新增文件，也没有别处的零碎）
  // ⚠️ 这些行买的是「看一趟的账」与「在一堆 run 里找到那一条」：此前页面上只有 footer
  //   两个数（in / out），cache 命中率与成本 —— 最直接对应账单的两个数 —— 一个都没有。
  // 2026-11-13（同批，实拍核对后补）：11383 → 11402（+19），两处：
  //     +10 inspector-page.html —— 树这一块 `flex-grow: 2`（三块都开着时它只有 134px ≈ 三行，
  //         23 行只看得见 3 行，+4）、`#tree-bar` 基础规则搬到 `.cmp-on` 之前（`noDescendingSpecificity`
  //         是失败项，+2）、回填提示里去掉 `**没有**`（banner 走 textContent，+1）、`/` 快捷键的
  //         `?.` 与口径注（+3）
  //     +9  panel-logic.ts —— 全是 `biome --write` 的换行（长参数表按 100 列折断），代码零变化
  //   ⚠️ 这条数字只能靠**跑一遍数出来**：`biome --write` 也会改行数，手算必错。
  // 2026-11-13 二次修（**在飞重画吃状态 / 读 run 失败不出声 / 总账缺耗时**）：11402 → 11443（+41）=
  //     +26 panel-logic.ts —— `fmtMs` 抽出并导出（列表 / 总账 / 在飞共用一份，+10，含「两套格式
  //         会让同一个数在两处长得不一样」的注）、总账「耗时」项（根 span 的 `endedAt − startedAt`，
  //         含「两端都必须有、在飞不显示」的口径注与 `st > 0` 判据，+16）
  //     +15 inspector-page.html —— `open()` 失败出声（`try/catch` + `!res.ok` 两个分支各给一句
  //         用户可见的话，含「右栏仍是上一条」的注，+17）、`fmtMs` 改从 panel-logic import
  //         （删本地定义 -1、import 列表 +1）、其余零碎 -2
  //   ⚠️ 本笔**没有新增视图**：改的是「用户刚做的操作在下一帧被自己撤销」与「读失败静默留白」。
  // 2026-11-13 三笔「事实到了终端、没到面板」（**缺陷修复**）：11443 → 11688（+245，与实测同值）。
  // 五处，逐文件（数字都是**跑一遍数出来的**，`biome --write` 前后会差几行，别手算）：
  //    +145  dev-lock.ts         **新文件**（实测 145；基线 153）：写者锁 + 三条边界注
  //     +37  panel-logic.ts      实测 1182（基线 1171 → 1182）：`budgetLine` + `fmtBudgetTokens`
  //          + 「为什么到百万要进位成 M」的注（`5000k` 看着像谁打错了）
  //     +33  dev.ts              实测 810（基线 818 内，未抬）：抢锁 / 放锁 / `panelPort` /
  //          devState 合并两个来源的 warning
  //     +17  dev-runner.ts       实测 614（基线 629 内，未抬）：孤儿集合与 `orphanWarning`
  //     +17  inspector-page.html 实测 2109（基线 2166 内，未抬）：`#budget` 读数位 + CSS + 填充
  //     −4   被替换掉的旧行 + 两处格式化压回来的换行
  //   ─────
  //    +245  与实测总量一致（11443 + 245 = 11688，见下方断言）
  // ⚠️ 本笔**没有新增视图、也没有新命令**：改的是三件事的**去向** —— 框架那句
  //   「孤儿能力告警」原本只 `console.warn` 在子进程终端（stdio 全 inherit，滚过去就没了）、
  //   预算上限原本只在总账里（要选中一条**已完成的** run 才看得到）、
  //   两个实例的写者重叠原本没有任何人知道（`dev-runner.ts` 的「单进程写者前提天然满足」
  //   只在一次会话内成立）。三处的判据都有用例：`test/dev-lock.test.mjs` 7 条、
  //   `panel-logic.test.mjs` 的 `budgetLine` 3 条、`panel-truth.test.mjs` 3 条接线守卫。
  // 2026-12-05（dependabot 批次随修，Biome 2.6.9）：11688 → 11690（+2）=
  //   inspector-page.html 的 `.md-p/.md-list/.md-pre :last-child` 覆盖移到三条基础规则**之后**
  //   —— 2.6.9 的 `noDescendingSpecificity` 把它标成告警（特异度须沿源码序递增）；
  //   级联结果不变（0-2-0 > 0-1-0），+2 行是「为什么刻意放后」的注。单文件基线未抬（在 2166 内）。
  const TOTAL_BUDGET = 11690;

  it('W1 规模棘轮：单文件不超基线、总量不超基线、每个文件都登记在表', () => {
    const files = readdirSync(SRC).filter((f) => f.endsWith('.ts') || f.endsWith('.html'));
    let total = 0;
    const problems = [];
    for (const f of files) {
      // 与 `wc -l` 同口径：数换行符（文件末的尾换行使 split('\n').length 会多 1）
      const lines = (
        readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8').match(/\n/g) ?? []
      ).length;
      total += lines;
      const budget = LINE_BUDGET[f];
      if (budget === undefined) {
        problems.push(`新文件 ${f} 没在 LINE_BUDGET 里登记（新增文件必须显式登记基线）`);
      } else if (lines > budget) {
        problems.push(`${f} 超了：${lines} 行 > 基线 ${budget}（棘轮只许降不许升）`);
      }
    }
    const unregistered = Object.keys(LINE_BUDGET).filter((f) => !files.includes(f));
    for (const f of unregistered) {
      problems.push(`${f} 在基线表里但文件不存在了（删文件要把基线条目一起删）`);
    }
    if (total > TOTAL_BUDGET) {
      problems.push(`总行数 ${total} > 基线 ${TOTAL_BUDGET}`);
    }
    assert.deepEqual(problems, [], problems.join('\n'));
  });

  // ---------- W3：源码侧前置（不依赖 dist 就能红）----------
  it('W3 下发浏览器的模块只许 `import type`（值导入 ⇒ 产物带真 import ⇒ 浏览器 404 ⇒ 白屏）', () => {
    for (const name of BROWSER_MODULES) {
      const src = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8');
      assert.equal(
        /^import\s+(?!type\b)/m.test(src),
        false,
        `${name}.ts 出现了值导入 —— 它会随产物下发浏览器，而 STATIC 白名单里没有它的依赖`,
      );
      assert.equal(
        /^export\s*(\*|\{[^}]*\})\s*from/m.test(src),
        false,
        `${name}.ts 出现了 re-export —— 同上，产物会带真 import`,
      );
    }
  });

  // ---------- W2：产物侧（真 import 在编译后才现形）----------
  const distMissing = BROWSER_MODULES.some((f) => !existsSync(new URL(`${f}.js`, DIST_URL)));
  if (distMissing) {
    distReadyOrLoud(
      fileURLToPath(new URL('../dist/panel-logic.js', import.meta.url)),
      'CLI 构建产物',
    );
  }
  it('W2 产物 panel-logic.js / markdown.js 运行期零 import', { skip: distMissing }, () => {
    for (const name of BROWSER_MODULES) {
      const built = readFileSync(new URL(`${name}.js`, DIST_URL), 'utf8');
      // 只看**行首**：tsc 会保留注释（块注释里可能出现 "import" 字样），行首的才是真语句
      assert.equal(
        /^import\s/m.test(built),
        false,
        `dist/${name}.js 带有运行期 import —— 浏览器取不到它的依赖（STATIC 白名单），面板白屏`,
      );
      assert.equal(
        /^export\s*(\*|\{[^}]*\})\s*from/m.test(built),
        false,
        `dist/${name}.js 带有 re-export —— 同上`,
      );
    }
  });

  // ---------- W5：STATIC 白名单 ↔ dist/inspector 实际文件 ----------
  // 为什么这条存在：copy-assets 是**整树递归**拷贝 trace-view 的 dist，而
  // inspector-routes.ts 的 STATIC 白名单是**硬编码**文件名 —— trace-view 拆出一个新模块
  // （比如 index.js 多分一个文件）时，拷贝会带上它、白名单却没有 ⇒ 浏览器 import 它时
  // 404、面板白屏，而 node 侧单测照样全绿（它们 import 的是 TS 源，不受白名单约束）。
  // 白名单本身保持显式（要批谁进面板是安全决定，不该由目录内容自动放行），
  // 但「dist/inspector 里的每个 .js/.css 都在白名单里」可以机器核 —— 计数算出来，不写死。
  const DIST_INSPECTOR_URL = new URL('inspector/', DIST_URL);
  const inspectorDistMissing = !existsSync(DIST_INSPECTOR_URL);
  if (inspectorDistMissing) {
    distReadyOrLoud(fileURLToPath(new URL('index.js', DIST_INSPECTOR_URL)), 'CLI 构建产物');
  }
  it('W5 dist/inspector 的每个 .js/.css 都在 STATIC 白名单里（双向集合相等）', {
    skip: inspectorDistMissing,
  }, () => {
    const shipped = readdirSync(DIST_INSPECTOR_URL).filter(
      (f) => f.endsWith('.js') || f.endsWith('.css'),
    );
    // 从源码的 STATIC 字面量里抽出「映射进 ASSETS 目录」的键（panel-logic/markdown
    // 在 dist 根、不在 dist/inspector，不属于本断言的集合）
    const routes = readFileSync(new URL('../src/inspector-routes.ts', import.meta.url), 'utf8');
    const whitelisted = [...routes.matchAll(/\['([^']+)', join\(ASSETS, '([^']+)'\)\]/g)].map(
      (m) => {
        assert.equal(
          m[1],
          m[2],
          `STATIC 里 '${m[1]}' 映射到 '${m[2]}' —— URL 名与磁盘名不一致，排查 404 时要多绕一层`,
        );
        return m[1];
      },
    );
    assert.ok(
      whitelisted.length >= 3,
      `只解析到 ${whitelisted.length} 条 ASSETS 白名单条目 —— 解析锚点大概率失效了（本守卫在空转）`,
    );
    assert.deepEqual(
      [...whitelisted].sort(),
      [...shipped].sort(),
      'dist/inspector 的实际文件与 STATIC 白名单不一致 —— ' +
        'trace-view 拆/并了模块文件？拷贝是整树递归的，白名单必须同步（漏了 = 浏览器 404 白屏）',
    );
  });

  // ---------- W4：并排态的状态与 DOM 必须同源 ----------
  it('W4 并排态：`state.compare = []` 只许出现在 exitCompare 里（清状态必须伴随 DOM 复位）', () => {
    // **为什么这条存在**（2026-10-05 入库前评审实证的缺陷）：run 列表的**普通单击**分支
    // 只做 `state.compare = []` 而**不复位 DOM** ⇒ 右栏残留上一对的调用树、差异摘要还是
    // 上一对的 diff、`cmp-on` 布局仍在，而列表里的 `.run.cmp` 标记已经消失 ⇒ 用户按看到的
    // 读，读到的是**张冠李戴**（正是该段注释自己写明要避免的形态）。
    //
    // 修法就是让「清空」只能走 `exitCompare()`（它内部调 `resetCompareDom()`）。
    // 面板是本仓唯一没有单测的复杂逻辑（无 jsdom），所以只能在**文本层**守这一条。
    //
    // ⚠️ **射程**：守的是「裸清空」这个**已知形态**。`state.compare.length = 0` /
    // `splice(0)` 之类绕过不在射程内 —— 与 W2/W3 同款定位：守卫不是证明，是「有人
    // 再犯同一个形态时会被叫醒」。面板若将来有了 jsdom 单测，这条可以退成备忘。
    const html = readFileSync(new URL('../src/inspector-page.html', import.meta.url), 'utf8');
    const clears = [...html.matchAll(/state\.compare\s*=\s*\[\s*\]/g)];
    assert.equal(
      clears.length,
      1,
      `\`state.compare = []\` 出现了 ${clears.length} 次（只许 1 次，在 exitCompare 里）——` +
        ' 别处清空会让 DOM 留在屏幕上（右栏与差异摘要还是上一对的）',
    );
    const fnStart = html.indexOf('function exitCompare()');
    assert.ok(fnStart > 0, '找不到 `function exitCompare()`（改名了？那这条守卫要跟着改）');
    const fnEnd = html.indexOf('\n      }', fnStart);
    const at = clears[0].index;
    assert.ok(
      at > fnStart && at < fnEnd,
      '清空 `state.compare` 不在 `exitCompare` 内 —— 新加的清空点必须调 `exitCompare()`',
    );
  });

  // ---------- W6：右栏三块的折叠态只有一个写入口 ----------
  it('W6 三块折叠：`data-open` 与 `aria-expanded` 必须由同一个函数一起写', () => {
    // **为什么这条存在**（2026-11-12 ref-panel-panes）：折叠态有两个消费者 —— CSS（按
    // `[data-open]` 决定显隐与分高度）与辅助技术（按 `aria-expanded` 宣告状态）。两处各写
    // 一遍就必然有一天只改了一处：屏幕上是收着的、读屏软件说「展开」，或者反过来。
    // 面板没有 jsdom 单测（本仓唯一没有的复杂逻辑）⇒ 只能在**文本层**守住「只有一个写入口」。
    //
    // ⚠️ 射程：守的是「`dataset.open` 直接被赋值」这个已知形态。`setAttribute('data-open', …)`
    // 之类绕道不在射程内 —— 与 W4 同款定位：守卫不是证明，是「有人再犯同一个形态时会被叫醒」。
    const html = readFileSync(new URL('../src/inspector-page.html', import.meta.url), 'utf8');

    // ① 三块都在（少一块 = 那块又回到「永远展开、抢别人高度」的老形态）
    for (const id of ['pane-trace', 'pane-summary', 'pane-reply']) {
      assert.match(
        html,
        new RegExp(`id="${id}"`),
        `找不到 \`#${id}\` —— 三块的 id 是折叠接线的锚点`,
      );
    }
    assert.equal(
      [...html.matchAll(/class="pane-head"/g)].length,
      3,
      '三块必须各有一个标题栏（折叠的点击落点）—— 少了的那块只能靠 JS 改样式，而面板没有单测',
    );

    // ② 写入点只许一处
    const writes = [...html.matchAll(/\.dataset\.open\s*=/g)];
    assert.equal(
      writes.length,
      1,
      `\`.dataset.open =\` 出现了 ${writes.length} 次（只许 1 次，在 applyPane 里）——` +
        ' 别处写会让 data-open 与 aria-expanded 分叉（视觉与语义说两套话）',
    );
    const fnStart = html.indexOf('function applyPane(');
    assert.ok(fnStart > 0, '找不到 `function applyPane()`（改名了？那这条守卫要跟着改）');
    const fnEnd = html.indexOf('\n      }', fnStart);
    const body = html.slice(fnStart, fnEnd);
    assert.ok(
      writes[0].index > fnStart && writes[0].index < fnEnd,
      '`data-open` 不在 `applyPane` 内 —— 新加的开关必须走 `applyPane`',
    );
    assert.match(
      body,
      /setAttribute\(\s*'aria-expanded'/,
      '`applyPane` 里必须同时写 `aria-expanded` —— 只改 data-open 时读屏软件读到的还是「展开」',
    );
  });
});
