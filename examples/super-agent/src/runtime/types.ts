/**
 * 六图策略层的公共类型。
 *
 * 这里是**应用层的词汇**，不是 agentia 框架的词汇 —— 框架给的是引擎（task / approval /
 * memory / trace），图里那套「L0–L3、记忆分层、打扰决策、信任边界、检查点」是产品策略，
 * 两者分开才不会把策略塞进框架（框架刻意不做这些）。
 */
import type { TraceSink } from '@migor/agentia';

/** 图 4/6：工具网关的四级权限 */
export type RiskLevel = 'L0' | 'L1' | 'L2' | 'L3';

export interface RiskRule {
  level: RiskLevel;
  /** 人看的一句话：为什么是这个级别 */
  why: string;
  /** L2 的确认在多少毫秒后作废（缺省 24h） */
  approvalTtlMs?: number;
}

/**
 * 图 3/6：记忆分层。工作记忆随会话清空，其余三级是「不能丢的」真值。
 * 生命周期：working → episodic（夜间压缩）→ semantic（晋升）→ profile（用户可见可改）。
 */
export type MemoryTier = 'working' | 'episodic' | 'semantic' | 'profile';

export interface MemoryEntry {
  /** 事实的稳定键（同一事实更新时沿用，保留旧值历史） */
  key: string;
  value: string;
  tier: MemoryTier;
  /** 来源类型：用户说的 / 工具读的 / 网页邮件等外部 / 记忆推断 */
  origin: 'user' | 'tool' | 'web' | 'inferred';
  /** 来源的具体标识（文件路径 / URL / 消息 id），每条注入都可点开看 */
  source: string;
  /** 写入时间戳（时效衰减用） */
  at: number;
  /** 置信度 0–1，低于阈值的候选不写 */
  confidence: number;
  /** 撤销入口：被撤销的条目仍在日志里，但不再召回 */
  revoked?: boolean;
}

/** 图 6/6：信任边界的来源标签 —— 外部内容一律 web，不可冒充 user */
export type ContentOrigin = 'user' | 'tool' | 'web' | 'memory';

export interface TaggedContent {
  text: string;
  origin: ContentOrigin;
  source: string;
  /** 净化时剥掉的可执行指令片段（供审计与「行为记录」展示） */
  stripped: string[];
}

/** 图 2/6：四层架构的公共上下文 —— 租户 / 用户 / 目标 / 幂等键 */
export interface GoalContext {
  tenantId: string;
  userId: string;
  goalId: string;
  traceId: string;
}

/** 图 5/6：打扰决策的输入 */
export interface DisturbanceSignal {
  /** 重要性 0–1 */
  importance: number;
  /** 紧急度 0–1 */
  urgency: number;
  /** 该用户此刻是否免打扰（由宿主日历/偏好给） */
  quietHours: boolean;
}

export type NotifyChannel = 'push' | 'wechat' | 'email-digest' | 'silent';

/** 图 6/6：步骤级检查点 —— 只记一次，回放直接返回，不重调 */
export interface Checkpoint {
  seq: number;
  step: string;
  /** 该步骤的业务输入摘要（不记密钥 / 大对象） */
  input: string;
  /** 已提交的结果（回放时直接返回） */
  output: string;
  /** 工作流版本：改了步骤顺序时老任务仍按老版本回放 */
  workflowVersion: string;
  at: number;
}

/** 审计事件（append-only，图 2/4/6 的可观测底座） */
export interface AuditEvent {
  seq: number;
  at: number;
  traceId: string;
  /** 谁做的：模型 / 人 / 系统 */
  actor: 'agent' | 'human' | 'system';
  action: string;
  /** allow / confirm / deny / record */
  decision: 'allow' | 'confirm' | 'deny' | 'record';
  level?: RiskLevel;
  detail?: Record<string, unknown>;
}

export interface StrategyOptions {
  sinks?: TraceSink[];
  /** 注入时钟，便于 demo 确定性与时效衰减断言 */
  now?: () => number;
}
