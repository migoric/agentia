#!/usr/bin/env node
/**
 * 下游金丝雀 —— 把**当前工作树**打出来的 `@migor/agentia` / `@migor/agentia-pg`
 * 装进两个下游仓（harness / service），跑它们与引擎的接地面冒烟。
 * （决策：2026-12-04 ref-downstream-canary）
 *
 * ## 为什么存在
 *
 * 本仓 verify 全绿 ≠ 下游不炸：0.11.0 的破坏性变更（`maxQueued` 配缺省
 * `concurrency` 改为构造期拒绝）是 agentia-service 升级时**自己**撞上的 ——
 * 本仓 CI 没有任何一格跑「下游的测试」，破坏是在下游升级时才现形的。
 * 本脚本把那一格补上，而且装的不是 npm 上已发布的版本，是**当前树
 * `npm pack` 出来的 tarball** —— 破坏在合并前现形，不是发版后。
 *
 * ## 冒烟是什么、不是什么
 *
 * 复刻的**不是**下游的完整 `npm run check`（下游的 version:check 守的是它自己的
 * 发布面 —— README 徽章 / CHANGELOG 与 package.json 对不对得上，与引擎无关，
 * 引擎 PR 不该被那种红拦住），而是与 agentia 的接地面：
 *
 *   · agentia-harness：typecheck + 单测 + e2e:offline（那层真跑 HTTP / SSE / 重试，
 *     是线协议唯一被真打的地方 —— 单测全用注入客户端，碰不到它）；
 *   · agentia-service：typecheck + 单测（它本身是引擎的业务宿主，单测全真装配）。
 *
 * 下游两仓都是 public（migoric/agentia-harness / migoric/agentia-service），
 * CI 用默认 token 即可 checkout，不需要 secret。
 *
 * ## 用法
 *
 *   npm run build && npm run build:pg        # 前置：测的是产物（发布形态），不是 src
 *   node scripts/canary-downstream.mjs       # 缺省读 ../agentia-harness 与 ../agentia-service
 *
 * 下游路径用环境变量改（CI 把两仓 checkout 在仓内 `downstream/` 子目录）：
 *   CANARY_HARNESS_DIR / CANARY_SERVICE_DIR
 *
 * ⚠️ 副作用如实说：它会在下游目录里跑 `npm ci`（**重建那个目录的 node_modules**），
 * 再 `npm install --no-save --no-package-lock <两个 tarball>` —— 下游的
 * package.json / package-lock.json 一个字不动，但 node_modules 会留在
 * 「换过引擎」的状态；想复原，到下游跑 `npm ci`。
 *
 * ## 红了的读法
 *
 * 两种：① 本仓的破坏性变更没打招呼（多数情况 —— 正是它要拦的）；
 * ② 下游 main 自己红着。② 也该拦：下游红着的时候合引擎，出了事无法归因
 * 是引擎的还是下游的。
 *
 * ## 退出码
 *
 *   0 = 两个下游都绿；  1 = 至少一个下游红（两个都会跑完，报告全给）；
 *   2 = 工具 / 前置错（产物没构建、目录不存在、装上来的不是刚打的包 ——
 *       那不是下游红，别去查下游）。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 工具 / 前置错（与「下游红」的 1 分开：排查方向不混淆）。 */
function fail2(msg) {
  console.error(`✖ ${msg}`);
  process.exit(2);
}

/**
 * 冒烟清单 —— 单源。CI job 与本机跑的都是这份；改冒烟范围只改这里。
 * `smoke` 经 shell 执行（带 `&&`），与 verify-all.sh 的步骤执行方式同理。
 */
const DOWNSTREAMS = [
  {
    id: 'agentia-harness',
    dir: process.env.CANARY_HARNESS_DIR ?? join(repoRoot, '..', 'agentia-harness'),
    // build 不可省：e2e:offline 跑的是 dist/cli.js（它有「dist 比 src 旧即红」的自证，
    // 缺产物直接拒跑）—— harness 自己的 CI 里 build 折在 check 里先于 e2e。
    smoke: 'npm run typecheck && npm run build && npm test && npm run e2e:offline',
  },
  {
    id: 'agentia-service',
    dir: process.env.CANARY_SERVICE_DIR ?? join(repoRoot, '..', 'agentia-service'),
    smoke: 'npm run typecheck && npm test',
  },
];

/** Windows 上 npm 是 npm.cmd（裸 spawn .cmd 会 EINVAL，CVE-2024-27980）。 */
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

/** 跑一条命令，输出直通（CI 日志要能看见下游测试挂在哪条）；失败返回 false，不抛。 */
function run(cmd, args, cwd, timeoutMs) {
  try {
    execFileSync(cmd, args, { cwd, stdio: 'inherit', timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
}

/** 带 `&&` 的冒烟串必须过 shell；Windows 走 cmd 包装（逐参数不经手转义，串是内部常量）。 */
function runShell(command, cwd, timeoutMs) {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd.exe', ['/d', '/s', '/c', command]]
      : ['bash', ['-c', command]];
  return run(cmd, args, cwd, timeoutMs);
}

const MIN = 60_000;

// ── 前置：产物必须在（要测的是「发布形态」，src 绿而产物没构建是另一回事）──────────
for (const rel of ['dist/index.js', 'packages/pg/dist/index.js']) {
  if (!existsSync(join(repoRoot, rel))) {
    fail2(
      `缺产物 ${rel} —— 金丝雀测的是打出来的包，不是 src。\n` +
        '  先跑：npm run build && npm run build:pg',
    );
  }
}

const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const pgPkg = JSON.parse(readFileSync(join(repoRoot, 'packages/pg/package.json'), 'utf8'));
if (rootPkg.version !== pgPkg.version) {
  fail2(
    `根包 ${rootPkg.version} ≠ pg 包 ${pgPkg.version} —— 三包同版是本仓硬约定，` +
      '版本不齐时打出来的两个包本身就装不到一起，先去对齐版本',
  );
}

// ── 打包（输出进临时目录，不污染仓库根）────────────────────────────────────────
const packDir = mkdtempSync(join(tmpdir(), 'agentia-canary-'));
const tarballs = [];
for (const [label, cwd] of [
  ['@migor/agentia', repoRoot],
  ['@migor/agentia-pg', join(repoRoot, 'packages/pg')],
]) {
  // --loglevel=error：pack 的 notice 会把 tarball 里每个文件列一遍（400+ 行），
  // CI 日志里那是纯噪声；出错时 error 级照样打。
  if (!run(NPM, ['pack', '--pack-destination', packDir, '--loglevel=error'], cwd, 5 * MIN)) {
    fail2(`npm pack 失败（${label}）—— 输出见上`);
  }
}
for (const f of readdirSync(packDir)) {
  if (f.endsWith('.tgz')) tarballs.push(join(packDir, f));
}
if (tarballs.length !== 2) {
  fail2(`打包后应恰好 2 个 tgz，实际 ${tarballs.length} 个：${tarballs.join(' · ')}`);
}

/** 解出 tgz 里 dist/index.js 的指纹 —— 装完后用它对拍「装上来的就是刚打的包」。 */
function tgzIndexHash(tgz) {
  const out = execFileSync('tar', ['-xzOf', tgz, 'package/dist/index.js'], {
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
  });
  return createHash('sha256').update(out).digest('hex');
}
const expected = new Map(tarballs.map((t) => [t, tgzIndexHash(t)]));

// ── 逐下游：换引擎 → 冒烟 ─────────────────────────────────────────────────────
const red = [];
for (const d of DOWNSTREAMS) {
  const dir = resolve(d.dir);
  console.log(`\n── ${d.id}（${dir}）──`);
  if (!existsSync(join(dir, 'package.json')) || !existsSync(join(dir, 'package-lock.json'))) {
    fail2(
      `${d.id} 的目录没有 package.json / package-lock.json：${dir}\n` +
        '  缺省读 ../agentia-harness 与 ../agentia-service；路径不对用' +
        ' CANARY_HARNESS_DIR / CANARY_SERVICE_DIR 指定',
    );
  }

  console.log('  · npm ci（按 lockfile 重建 node_modules —— 含 registry 版引擎）');
  if (!run(NPM, ['ci'], dir, 15 * MIN)) fail2(`${d.id} 的 npm ci 失败 —— 输出见上`);

  console.log(`  · 装入当前树的 tarball：${tarballs.map((t) => t.split('/').pop()).join(' · ')}`);
  if (!run(NPM, ['install', '--no-save', '--no-package-lock', ...tarballs], dir, 10 * MIN)) {
    fail2(`${d.id} 装 tarball 失败 —— 输出见上`);
  }

  // 自证：装进来的**必须**是刚打的那两个包。版本号证明不了（registry 与 tarball
  // 可能同号），对拍的是包内 dist/index.js 的 sha256 —— 「装了个寂寞」这种失效形态
  // （npm 因同号跳过替换）靠版本断言永远发现不了。
  for (const t of tarballs) {
    const name = t.includes('agentia-pg') ? 'agentia-pg' : 'agentia';
    const installed = join(dir, 'node_modules', '@migor', name, 'dist', 'index.js');
    const hash = createHash('sha256').update(readFileSync(installed)).digest('hex');
    if (hash !== expected.get(t)) {
      fail2(
        `${d.id} 里 @migor/${name} 的 dist/index.js 指纹 ≠ 刚打的包 ——\n` +
          '  引擎没被真换掉，继续跑等于金丝雀空转。查 npm install 那步的输出。',
      );
    }
  }
  console.log(`  · 自证通过：两个包的 dist/index.js 指纹 == 当前树产物（v${rootPkg.version}）`);

  console.log(`  · 冒烟：${d.smoke}`);
  if (!runShell(d.smoke, dir, 25 * MIN)) {
    console.error(`  ✖ ${d.id} 冒烟红 —— 失败细节见上方该仓自己的输出`);
    red.push(d.id);
  } else {
    console.log(`  ✔ ${d.id} 绿`);
  }
}

console.log('\n──────────────────────────────');
if (red.length > 0) {
  console.error(`✖ 下游金丝雀红：${red.join(' · ')}（引擎 v${rootPkg.version} 的当前树产物）`);
  console.error('  读法：本仓有没打招呼的破坏性变更，或下游 main 自己红着 —— 先分清楚再动。');
  process.exit(1);
}
console.log(
  `✔ 下游金丝雀全绿（${DOWNSTREAMS.map((d) => d.id).join(' · ')} × 引擎 v${rootPkg.version} 当前树产物）`,
);
