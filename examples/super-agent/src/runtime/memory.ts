/**
 * 记忆系统 —— 图 3/6「写入、召回与生命周期」的应用层实现。
 *
 * 框架给的 `MemoryStore` 是一块 CAS 的 KV（水合 → 回写），它是**存储**，不是**记忆系统**。
 * 图里的三件事框架刻意不做，都在这里：
 *   A 写入路径：对话/任务结果 → 提炼器 → 过滤器 → 写入决策 → 记忆库（带来源+时间戳+可撤销）
 *   B 召回路径：查询改写 → 混合检索 → 重排+时效衰减 → 预算裁剪注入
 *   C 分层与生命周期：working → episodic → semantic → profile，夜间整理合并/冲突/淘汰
 *
 * 提炼器在 demo 里是**确定性的规则抽取**（零 key）；生产换成 LLM 抽取时，接口不变，
 * 只要实现 `ExtractStrategy` 即可 —— 这正是「记忆是可审计的数据，不是模型权重」的好处。
 */
import type { MemoryEntry, MemoryTier, StrategyOptions } from './types.js';

/** 提炼策略：从一段对话/任务结果里抽出候选事实 */
export interface ExtractStrategy {
  extract(text: string, origin: MemoryEntry['origin'], source: string, at: number): MemoryEntry[];
}

/** 过滤器：敏感信息默认不存，存之前先问 —— 这里用规则挡，生产可接 PII 服务 */
const SENSITIVE = [
  { re: /\b\d{17}[\dXx]\b/, name: '证件号' },
  { re: /\b\d{16,19}\b/, name: '卡号' },
  { re: /sk-[A-Za-z0-9_-]{12,}/, name: '密钥' },
];

export interface FilterResult {
  kept: MemoryEntry[];
  dropped: Array<{ entry: MemoryEntry; why: string }>;
  needConfirm: MemoryEntry[];
}

export function filterCandidates(candidates: MemoryEntry[], minConfidence = 0.5): FilterResult {
  const kept: MemoryEntry[] = [];
  const dropped: FilterResult['dropped'] = [];
  const needConfirm: MemoryEntry[] = [];
  for (const e of candidates) {
    const hit = SENSITIVE.find((s) => s.re.test(e.value) || s.re.test(e.key));
    if (hit) {
      dropped.push({ entry: e, why: `敏感信息默认不存：${hit.name}` });
      continue;
    }
    if (e.confidence < minConfidence) {
      dropped.push({ entry: e, why: `置信度 ${e.confidence} 低于阈值 ${minConfidence}` });
      continue;
    }
    if (e.confidence < 0.75) {
      needConfirm.push(e); // 敏感 / 与旧值冲突：先问人（demo 里只是标记）
      continue;
    }
    kept.push(e);
  }
  return { kept, dropped, needConfirm };
}

/**
 * 「偏好靠窗」「预算 1.2 万」这类示例事实的确定性提炼器。
 * 真跑时把它换成 LLM 抽取（同一个接口），demo 保持零 key 可断言。
 */
export class RuleExtractor implements ExtractStrategy {
  private readonly patterns: Array<{ re: RegExp; key: string; tier: MemoryTier }> = [
    { re: /偏好靠窗|喜欢靠窗|要靠窗/, key: 'seat.preference', tier: 'semantic' },
    { re: /预算\s*1\.2\s*万|不超过\s*1\.2\s*万|12000/, key: 'trip.budgetCny', tier: 'semantic' },
    { re: /常住酒店|常住(.{2,8}酒店)/, key: 'hotel.preference', tier: 'semantic' },
    { re: /下周二去东京|去东京出差/, key: 'trip.destination', tier: 'episodic' },
    // 下面两条是「提炼器会抽出、但过滤器必须拦掉」的候选：
    // 真实的 LLM 提炼器确实会把「身份证号是 xxx」抽成事实，敏感过滤发生在下一站。
    { re: /身份证\s*\d{17}[\dXx]/, key: 'identity.document', tier: 'episodic' },
    { re: /密钥\s*sk-[A-Za-z0-9_-]{12,}/, key: 'credential.key', tier: 'episodic' },
  ];

  extract(text: string, origin: MemoryEntry['origin'], source: string, at: number): MemoryEntry[] {
    const out: MemoryEntry[] = [];
    for (const p of this.patterns) {
      const m = text.match(p.re);
      if (!m) continue;
      out.push({
        key: p.key,
        value: m[0],
        tier: p.tier,
        origin,
        source,
        at,
        confidence: 0.92,
      });
    }
    return out;
  }
}

export interface WritePathResult {
  written: MemoryEntry[];
  dropped: FilterResult['dropped'];
  needConfirm: MemoryEntry[];
  /** 被更新的旧值（保留历史，不抹掉） */
  superseded: MemoryEntry[];
}

export interface RecallResult {
  /** 注入上下文的条目（已按预算裁剪） */
  injected: MemoryEntry[];
  /** 每条注入的来源标注，供用户点开查看/纠正/删除 */
  citations: Array<{ key: string; source: string; origin: string }>;
  /** 查询改写后的检索词（可观测：改写成什么样） */
  rewritten: string[];
  /** 检索后、裁剪前的候选及得分（可观测：为什么选这几条） */
  ranked: Array<{ entry: MemoryEntry; score: number }>;
}

export class MemorySystem {
  private readonly entries: MemoryEntry[] = [];
  private readonly now: () => number;
  private readonly extractor: ExtractStrategy;

  constructor(opts: StrategyOptions & { extractor?: ExtractStrategy } = {}) {
    this.now = opts.now ?? Date.now;
    this.extractor = opts.extractor ?? new RuleExtractor();
  }

  /** A 写入路径：提炼 → 过滤 → 写入决策（新增/更新/忽略）→ 落库 */
  writePath(text: string, origin: MemoryEntry['origin'], source: string): WritePathResult {
    const candidates = this.extractor.extract(text, origin, source, this.now());
    const filtered = filterCandidates(candidates);
    const written: MemoryEntry[] = [];
    const superseded: MemoryEntry[] = [];

    for (const e of filtered.kept) {
      const old = this.entries.find((x) => x.key === e.key && !x.revoked);
      if (old) {
        if (old.value === e.value) continue; // 忽略：值没变
        old.revoked = true; // 旧值保留历史，标记撤销
        superseded.push({ ...old });
      }
      this.entries.push(e);
      written.push(e);
    }
    return { written, dropped: filtered.dropped, needConfirm: filtered.needConfirm, superseded };
  }

  /** B 召回路径：查询改写 → 混合检索 → 重排+时效衰减 → 预算裁剪注入 */
  recallPath(
    query: string,
    opts: { maxEntries?: number; maxChars?: number; halfLifeMs?: number } = {},
  ): RecallResult {
    const maxEntries = opts.maxEntries ?? 3;
    const maxChars = opts.maxChars ?? 200;
    const halfLifeMs = opts.halfLifeMs ?? 30 * 24 * 60 * 60 * 1000;
    const now = this.now();

    // 查询改写：把「订东京机票」补成 城市 / 意图 / 用户 三路检索词（demo 用规则）
    const rewritten = [query];
    if (/东京/.test(query)) rewritten.push('东京');
    if (/机票|航班/.test(query)) rewritten.push('seat.preference', 'trip.budgetCny');
    if (/酒店/.test(query)) rewritten.push('hotel.preference');

    // 混合检索（关键词命中 key/value/source）+ 时效衰减 + 分层权重
    const rank = this.entries
      .filter((e) => !e.revoked)
      .map((e) => {
        const hit = rewritten.some(
          (r) => e.key.includes(r) || e.value.includes(r) || e.source.includes(r),
        );
        const age = Math.max(0, now - e.at);
        const freshness = 0.5 ** (age / halfLifeMs);
        const tierWeight = { working: 0.6, episodic: 0.8, semantic: 1, profile: 1.2 }[e.tier];
        const score = (hit ? 1 : 0.15) * freshness * tierWeight * e.confidence;
        return { entry: e, score };
      })
      .sort((a, b) => b.score - a.score);

    // 预算裁剪：只放最有用的 N 条 + 总字数上限
    const injected: MemoryEntry[] = [];
    let chars = 0;
    for (const r of rank) {
      if (injected.length >= maxEntries) break;
      if (chars + r.entry.value.length > maxChars) continue;
      injected.push(r.entry);
      chars += r.entry.value.length;
    }
    return {
      injected,
      citations: injected.map((e) => ({ key: e.key, source: e.source, origin: e.origin })),
      rewritten,
      ranked: rank,
    };
  }

  /** C 生命周期：夜间整理 —— working → episodic → semantic → profile */
  consolidate(): { promoted: Array<{ key: string; from: MemoryTier; to: MemoryTier }> } {
    const promoted: Array<{ key: string; from: MemoryTier; to: MemoryTier }> = [];
    for (const e of this.entries) {
      if (e.revoked) continue;
      const next: Record<MemoryTier, MemoryTier | undefined> = {
        working: 'episodic',
        episodic: 'semantic',
        semantic: 'profile',
        profile: undefined,
      };
      const to = next[e.tier];
      if (to && e.confidence >= 0.85) {
        promoted.push({ key: e.key, from: e.tier, to });
        e.tier = to;
      }
    }
    return { promoted };
  }

  /** 撤销入口：用户可见可改可删（撤销后仍在日志里，不再召回） */
  revoke(key: string): boolean {
    const e = this.entries.find((x) => x.key === key && !x.revoked);
    if (!e) return false;
    e.revoked = true;
    return true;
  }

  snapshot(): MemoryEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }
}
