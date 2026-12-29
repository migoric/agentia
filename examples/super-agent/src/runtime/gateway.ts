/**
 * 工具网关 —— 图 4/6「权限分级与人工确认」的应用层实现。
 *
 * 框架的 `@Tool({ approval: 'required' })` 给的是**二元闸**（批 / 不批）。图里要的是四级：
 *   L0 只读自动放行 / L1 草稿可撤销自动放行 / L2 花钱必须确认 / L3 禁止永不执行。
 * 这一层把 binary 闸扩成四级，并补上三件框架刻意不做的事：
 *   ① 一次性令牌（确认后过期；重复提交被拒，避免重复扣款）
 *   ② 幂等键（at-least-once 重放不产生第二次副作用）
 *   ③ 审计（每级决定都落盘）
 *
 * 落点是框架已有的 `CapabilityMiddleware` 缝（`createApp({ middleware })`），不碰引擎。
 * 注意：L2 的「挂起等人」仍由框架的 `approval:'required'` 负责 —— 网关只做**判定 + 令牌 + 审计**，
 * 不重复实现挂起机制（那会和 TaskRecord 的 suspended 状态打架）。
 */
import type { CapabilityMiddleware } from '@migor/agentia';
import type { AuditLog } from './audit.js';
import type { AuditEvent, RiskLevel, RiskRule } from './types.js';

const DEFAULT_RULES: Record<RiskLevel, RiskRule> = {
  L0: { level: 'L0', why: '只读：自动放行，结果写入日志' },
  L1: { level: 'L1', why: '草稿/可撤销：自动放行，留撤销点' },
  L2: {
    level: 'L2',
    why: '花钱/对外发送：必须本人确认，带一次性令牌',
    approvalTtlMs: 24 * 60 * 60 * 1000,
  },
  L3: { level: 'L3', why: '禁止：永不自动执行，拒绝并记入审计' },
};

/** 分类依据：框架的 CapabilityMetadata.risk/sideEffect + 应用层的显式覆盖 */
export interface ClassifyInput {
  name: string;
  /** 来自 `ToolSpec.metadata` */
  risk?: 'read' | 'write' | 'external';
  sideEffect?: 'none' | 'idempotent' | 'non-idempotent';
  /** 应用层显式指定（如「转账到新账户」即便 risk=external 也升 L3） */
  forceLevel?: RiskLevel;
}

/** 纯函数：工具 → 风险等级（等级由工具声明，网关强制，模型无权自评） */
export function classifyTool(t: ClassifyInput): RiskRule {
  if (t.forceLevel) return { ...DEFAULT_RULES[t.forceLevel] };
  if (t.risk === 'read' || t.sideEffect === 'none') return { ...DEFAULT_RULES.L0 };
  if (t.sideEffect === 'idempotent') return { ...DEFAULT_RULES.L1 };
  if (t.risk === 'external' || t.sideEffect === 'non-idempotent') return { ...DEFAULT_RULES.L2 };
  return { ...DEFAULT_RULES.L2 }; // 未知一律按最严的「需确认」处理
}

interface PendingApproval {
  token: string;
  tool: string;
  input: Record<string, unknown>;
  expiresAt: number;
  used: boolean;
  traceId: string;
}

export interface GatewayDecision {
  level: RiskLevel;
  /** allow = 放行；confirm = 等人批（L2）；deny = 拒绝（L3） */
  verdict: 'allow' | 'confirm' | 'deny';
  why: string;
  /** L2 的令牌；只有它能在 approve() 里换一次执行 */
  token?: string;
}

export interface GatewayOptions {
  audit: AuditLog;
  now?: () => number;
  /** 显式规则（覆盖某几个工具的等级，如 book_flight = L2） */
  rules?: Record<string, RiskLevel>;
}

export class ToolGateway {
  private readonly audit: AuditLog;
  private readonly now: () => number;
  private readonly rules: Record<string, RiskLevel>;
  private readonly pending = new Map<string, PendingApproval>();
  /** 幂等账：同 key 第二次调用直接返回首次结果，不跑能力体 */
  private readonly done = new Map<string, unknown>();
  private tokenSeq = 0;

  constructor(opts: GatewayOptions) {
    this.audit = opts.audit;
    this.now = opts.now ?? Date.now;
    this.rules = opts.rules ?? {};
  }

  /** 判定一次调用：不执行，只决定 allow / confirm / deny 与令牌 */
  decide(tool: ClassifyInput, input: Record<string, unknown>, traceId: string): GatewayDecision {
    const rule = classifyTool({
      ...tool,
      ...(this.rules[tool.name] ? { forceLevel: this.rules[tool.name] } : {}),
    });
    const base = { level: rule.level, why: rule.why };

    if (rule.level === 'L3') {
      this.audit.append({
        traceId,
        actor: 'system',
        action: `${tool.name} 拒绝`,
        decision: 'deny',
        level: 'L3',
        detail: { reason: rule.why, tool: tool.name },
      });
      return { ...base, verdict: 'deny' };
    }

    if (rule.level === 'L2') {
      const token = `ap-${++this.tokenSeq}`;
      this.pending.set(token, {
        token,
        tool: tool.name,
        input,
        expiresAt: this.now() + (rule.approvalTtlMs ?? 86_400_000),
        used: false,
        traceId,
      });
      this.audit.append({
        traceId,
        actor: 'system',
        action: `${tool.name} 等待确认`,
        decision: 'confirm',
        level: 'L2',
        detail: {
          reason: rule.why,
          tool: tool.name,
          token,
          expiresAt: this.pending.get(token)?.expiresAt,
        },
      });
      return { ...base, verdict: 'confirm', token };
    }

    this.audit.append({
      traceId,
      actor: 'agent',
      action: `${tool.name} 放行`,
      decision: 'allow',
      level: rule.level,
      detail: { reason: rule.why, tool: tool.name },
    });
    return { ...base, verdict: 'allow' };
  }

  /**
   * 消费一次性令牌：成功返回该令牌绑定的入参，之后同令牌再次提交一律拒绝。
   * 24h 超时、不存在的令牌、已被消费的令牌 —— 三种都返回 undefined 并落审计。
   */
  approve(
    token: string,
    approved: boolean,
    decidedBy: string,
  ): { ok: true; tool: string; input: Record<string, unknown> } | { ok: false; reason: string } {
    const p = this.pending.get(token);
    if (!p) {
      this.rejectApproval(token, decidedBy, '令牌不存在');
      return { ok: false, reason: '令牌不存在' };
    }
    if (p.used) {
      this.rejectApproval(token, decidedBy, '令牌已被消费（重复提交被拒）');
      return { ok: false, reason: '令牌已被消费（重复提交被拒）' };
    }
    if (this.now() > p.expiresAt) {
      this.rejectApproval(token, decidedBy, '确认超时作废（24h）');
      return { ok: false, reason: '确认超时作废（24h）' };
    }
    if (!approved) {
      p.used = true;
      this.audit.append({
        traceId: p.traceId,
        actor: 'human',
        action: `${p.tool} 人拒绝`,
        decision: 'deny',
        level: 'L2',
        detail: { reason: '本人拒绝', decidedBy, token },
      });
      return { ok: false, reason: '本人拒绝' };
    }
    p.used = true;
    this.audit.append({
      traceId: p.traceId,
      actor: 'human',
      action: `${p.tool} 人批准`,
      decision: 'record',
      level: 'L2',
      detail: { reason: '本人批准，一次性令牌已消费', decidedBy, token },
    });
    return { ok: true, tool: p.tool, input: p.input };
  }

  private rejectApproval(token: string, decidedBy: string, reason: string): void {
    const p = this.pending.get(token);
    this.audit.append({
      traceId: p?.traceId ?? 'unknown',
      actor: 'human',
      action: '确认提交被拒',
      decision: 'deny',
      level: 'L2',
      detail: { reason, decidedBy, token },
    });
  }

  /** 幂等：同一 key 第二次调用直接返回首次结果（图 4/6 的「幂等键 t_77:s5」） */
  idempotent<T>(key: string, run: () => T): T {
    if (this.done.has(key)) return this.done.get(key) as T;
    const result = run();
    this.done.set(key, result);
    return result;
  }

  /** 包装成框架中间件：把判定挂到每次能力调用上（不改能力体一行） */
  asMiddleware(traceIdOf: () => string): CapabilityMiddleware {
    return (call, next) => {
      const level = this.rules[call.capability.name]
        ? classifyTool({
            name: call.capability.name,
            ...(this.rules[call.capability.name]
              ? { forceLevel: this.rules[call.capability.name] }
              : {}),
          }).level
        : classifyTool({
            name: call.capability.name,
            ...(call.capability.metadata?.risk !== undefined
              ? { risk: call.capability.metadata.risk }
              : {}),
            ...(call.capability.metadata?.sideEffect !== undefined
              ? { sideEffect: call.capability.metadata.sideEffect }
              : {}),
          }).level;

      if (level === 'L3') {
        const d = this.decide(
          {
            name: call.capability.name,
            forceLevel: 'L3',
          },
          (call.input ?? {}) as Record<string, unknown>,
          traceIdOf(),
        );
        throw new Error(`工具网关拒绝：${d.why}`);
      }
      // L0/L1/L2 的放行与确认由框架 approval:'required' + 宿主审批路由承接；
      // 这里只记审计，避免与 TaskRecord 的 suspended 状态双份实现。
      const d = this.decide(
        { name: call.capability.name, forceLevel: level },
        (call.input ?? {}) as Record<string, unknown>,
        traceIdOf(),
      );
      const idemKey = d.token ?? `${call.capability.name}:${JSON.stringify(call.input ?? {})}`;
      return this.idempotent(idemKey, () => next());
    };
  }

  /** 审计条目（断言用） */
  decisions(): AuditEvent[] {
    return this.audit.query({});
  }
}
