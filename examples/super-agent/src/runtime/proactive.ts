/**
 * 主动型 Agent —— 图 5/6「触发、调度与『该不该打扰你』」。
 *
 * 框架给了 Scheduler（定时派发）与 submit（任务），但「什么值得处理 / 该不该打扰」是策略，
 * 框架刻意不做（README「边界」那节）。这一层补三件：
 *   ① 触发去重 + 限流（第一级用规则挡掉绝大多数事件，别每条都跑模型 —— 成本纪律）
 *   ② 任务租约（去重键 + 过期）—— 对应图里的「任务租约 lease」
 *   ③ 打扰决策：重要性 × 紧急度 × 免打扰时段 → push / wechat / email-digest / silent
 *
 * 图里的一天例子：08:00 日程摘要（推送）、11:20 航班改签（推送）、15:00 巡检（静默）、
 * 22:30 免打扰时段（延后到明早）。demo 会原样复现这四条。
 */
import type { AuditLog } from './audit.js';
import type { DisturbanceSignal, NotifyChannel } from './types.js';

export interface ProactiveEvent {
  id: string;
  /** 事件来源：定时器 / 订阅 / 心跳 / 用户消息 */
  kind: 'timer' | 'subscription' | 'heartbeat' | 'user';
  at: number;
  signal: DisturbanceSignal;
  /** 事件正文（给 Router 的那句话） */
  prompt: string;
}

export interface RouteDecision {
  accept: boolean;
  why: string;
  /** accept 时给 dispatchGoal 的 goalId（幂等键前缀） */
  leaseKey?: string;
}

export class TriggerRouter {
  private readonly seen = new Map<string, number>();
  private readonly leases = new Map<string, number>();
  private readonly now: () => number;

  constructor(
    private readonly audit: AuditLog,
    opts: { now?: () => number; dedupeWindowMs?: number; leaseTtlMs?: number } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.dedupeTtl = opts.dedupeWindowMs ?? 60_000;
    this.leaseTtl = opts.leaseTtlMs ?? 5 * 60_000;
  }
  private readonly dedupeTtl: number;
  private readonly leaseTtl: number;

  /** 第一级过滤：规则挡重投 / 挡过频 / 挡静默heartbeat，绝不把每条都丢给模型 */
  route(event: ProactiveEvent, traceId: string): RouteDecision {
    const now = this.now();
    const last = this.seen.get(event.id);
    if (last !== undefined && now - last < this.dedupeTtl) {
      this.audit.append({
        traceId,
        actor: 'system',
        action: `事件 ${event.id} 去重`,
        decision: 'deny',
        detail: { reason: '去重窗口内重复事件', kind: event.kind },
      });
      return { accept: false, why: '去重窗口内重复' };
    }
    this.seen.set(event.id, now);

    // 心跳类事件：没有信号就静默（图里的「15:00 心跳巡检，无事发生→静默」）
    if (event.kind === 'heartbeat' && event.signal.importance < 0.3) {
      this.audit.append({
        traceId,
        actor: 'system',
        action: `事件 ${event.id} 静默`,
        decision: 'record',
        detail: { reason: '心跳无重要信号，记入明日日报', kind: event.kind },
      });
      return { accept: false, why: '心跳无重要信号，静默' };
    }

    const leaseKey = `${event.kind}:${event.id}`;
    this.leases.set(leaseKey, now + this.leaseTtl);
    this.audit.append({
      traceId,
      actor: 'system',
      action: `事件 ${event.id} 派发`,
      decision: 'allow',
      detail: { reason: '通过第一级规则过滤', kind: event.kind, leaseKey },
    });
    return { accept: true, why: '通过规则过滤', leaseKey };
  }

  /** 租约是否仍有效（防止过期事件被Worker捡起重跑） */
  leaseValid(leaseKey: string): boolean {
    const until = this.leases.get(leaseKey);
    return until !== undefined && this.now() <= until;
  }
}

/**
 * 打扰决策：重要性 × 紧急度 × 免打扰时段。
 * 静默不是丢掉 —— 记入明日日报（图里那句「低于阈值：静默记入明日日报」）。
 */
export function decideChannel(s: DisturbanceSignal): {
  channel: NotifyChannel;
  score: number;
  why: string;
} {
  const score = s.importance * s.urgency;
  if (score < 0.25) {
    return { channel: 'silent', score, why: '重要性×紧急度低于阈值，静默记入明日日报' };
  }
  if (s.quietHours && score < 0.7) {
    return { channel: 'email-digest', score, why: '免打扰时段且非紧急，并入邮件摘要/明早发送' };
  }
  if (score >= 0.7) {
    return { channel: 'push', score, why: '高重要且紧急，立即推送' };
  }
  return { channel: 'wechat', score, why: '需知晓但不紧急，走微信' };
}

/** 把打扰决策也落审计（图 6/6 的「行为记录」能看到为什么打扰/为什么没打扰） */
export function auditChannel(
  audit: AuditLog,
  eventId: string,
  traceId: string,
  s: DisturbanceSignal,
): { channel: NotifyChannel; score: number; why: string } {
  const d = decideChannel(s);
  audit.append({
    traceId,
    actor: 'system',
    action: `事件 ${eventId} 通知决策`,
    decision: d.channel === 'silent' ? 'record' : 'allow',
    detail: {
      reason: d.why,
      channel: d.channel,
      score: d.score,
      importance: s.importance,
      urgency: s.urgency,
      quietHours: s.quietHours,
    },
  });
  return d;
}
