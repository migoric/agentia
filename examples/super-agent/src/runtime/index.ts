/**
 * 六图策略层的统一装配（图 2/6「四层，运行时无状态」）。
 *
 *  ① 交互与触发层  → TriggerRouter（事件/定时/心跳/用户消息 + 去重限流）
 *  ② Agent 核心     → 现有 orchestrator 的 Router + Worker（无状态、可丢弃）
 *  ③ 能力层         → ToolGateway（L0–L3）+ MemorySystem（写入/召回）
 *  ④ 持久化层       → CheckpointLog（任务日志+检查点）+ AuditLog（审计·追踪·成本）+ MemorySystem（真值）
 *
 * 装配体刻意不碰框架引擎：框架原语（task / approval / memory / trace）照旧，六图是套在上面的
 * 产品策略。这样现有 demo 与 e2e 门禁一行不用改。
 */
import { AuditLog } from './audit.js';
import { CheckpointLog } from './checkpoint.js';
import { ToolGateway } from './gateway.js';
import { MemorySystem } from './memory.js';
import { TriggerRouter } from './proactive.js';
import { TrustBoundary } from './trust.js';
import type { StrategyOptions } from './types.js';

export interface PersonalAgentRuntimeOptions extends StrategyOptions {
  workflowVersion?: string;
  /** 工具 → 风险等级覆盖（如 book_flight = L2） */
  toolRules?: Record<string, import('./types.js').RiskLevel>;
}

export class PersonalAgentRuntime {
  readonly audit: AuditLog;
  readonly gateway: ToolGateway;
  readonly memory: MemorySystem;
  readonly trust: TrustBoundary;
  readonly trigger: TriggerRouter;
  readonly checkpoints: CheckpointLog;
  readonly workflowVersion: string;

  constructor(opts: PersonalAgentRuntimeOptions = {}) {
    const now = opts.now ?? Date.now;
    this.audit = new AuditLog({ now });
    this.gateway = new ToolGateway({
      audit: this.audit,
      now,
      ...(opts.toolRules !== undefined ? { rules: opts.toolRules } : {}),
    });
    this.memory = new MemorySystem({
      now,
      ...(opts.sinks !== undefined ? { sinks: opts.sinks } : {}),
    });
    this.trust = new TrustBoundary(this.audit);
    this.trigger = new TriggerRouter(this.audit, { now });
    this.checkpoints = new CheckpointLog(this.audit, { now });
    this.workflowVersion = opts.workflowVersion ?? 'v1';
  }

  /** 行为记录（图 6/6：用户能看到 Agent 做过什么、为什么） */
  behaviorRecord(): string {
    return this.audit.render();
  }
}

export { AuditLog } from './audit.js';
export { CheckpointLog } from './checkpoint.js';
export { ToolGateway, classifyTool } from './gateway.js';
export { MemorySystem, RuleExtractor, filterCandidates } from './memory.js';
export { TriggerRouter, decideChannel, auditChannel } from './proactive.js';
export { TrustBoundary } from './trust.js';
export type * from './types.js';
