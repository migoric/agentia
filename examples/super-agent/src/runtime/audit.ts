/**
 * 审计日志 —— append-only、带 trace_id / token / 成本，对应图 2/6 的「审计·追踪·成本」与
 * 图 6/6 的「每一步都有 trace_id、token 与成本记录；用户可以在行为记录里看到做过什么」。
 *
 * 为什么单独一层：框架给的是 TraceSink（整棵树收尾导出），而「行为记录」要的是**按人可读的
 * 决策流水**（哪一步被拒、谁批的、风险等级）。两者互补，不是替代 —— 审计是 append-only
 * 的业务账，trace 是引擎账。演示内存实现；生产换只追加的库（SQLite append 表 / 对象存储）。
 */
import type { AuditEvent, RiskLevel } from './types.js';

export interface AuditQuery {
  traceId?: string;
  actor?: AuditEvent['actor'];
  decision?: AuditEvent['decision'];
}

export class AuditLog {
  private readonly events: AuditEvent[] = [];
  private readonly now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
  }

  /** 只追加：返回刚写入的那条（带序号），不提供任何修改/删除入口 */
  append(e: Omit<AuditEvent, 'seq' | 'at'>): AuditEvent {
    const event: AuditEvent = { seq: this.events.length + 1, at: this.now(), ...e };
    this.events.push(event);
    return event;
  }

  query(q: AuditQuery = {}): AuditEvent[] {
    return this.events.filter(
      (e) =>
        (q.traceId === undefined || e.traceId === q.traceId) &&
        (q.actor === undefined || e.actor === q.actor) &&
        (q.decision === undefined || e.decision === q.decision),
    );
  }

  /** 行为记录：人可读的一行一条，用户据此看到「Agent 做过什么、为什么」 */
  render(): string {
    return this.events
      .map((e) => {
        const who = { agent: 'Agent', human: '人', system: '系统' }[e.actor];
        const why = e.detail?.reason ?? e.detail?.why ?? '';
        const level = e.level ? `[${e.level}] ` : '';
        return `${String(e.seq).padStart(3)} ${e.traceId.slice(0, 8)} ${who} ${e.decision} ${level}${e.action}${why ? ` — ${why}` : ''}`;
      })
      .join('\n');
  }

  /** 审计条目数（断言与展示用） */
  get size(): number {
    return this.events.length;
  }

  /** 只读快照，避免外部拿到可变数组 */
  snapshot(): AuditEvent[] {
    return this.events.map((e) => ({ ...e }));
  }
}

/** 一个带成本累计的审计包装：把 token/USD 也记进 detail（图 6/6 的「token 与成本记录」） */
export function withCost(
  log: AuditLog,
  e: Omit<AuditEvent, 'seq' | 'at' | 'detail'> & {
    tokens?: number;
    costUsd?: number;
    detail?: Record<string, unknown>;
  },
): AuditEvent {
  const { tokens, costUsd, detail, ...rest } = e;
  return log.append({
    ...rest,
    detail: {
      ...(detail ?? {}),
      ...(tokens !== undefined ? { tokens } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
    },
  });
}

/** 风险等级的文字说明（审计里落 level 的同时也落 why，行为记录才读得懂） */
export const LEVEL_WHY: Record<RiskLevel, string> = {
  L0: '只读：自动放行，结果写入日志',
  L1: '草稿/可撤销：自动放行，留撤销点',
  L2: '花钱/对外发送：必须本人确认，带一次性令牌',
  L3: '禁止：永不自动执行，拒绝并记入审计',
};
