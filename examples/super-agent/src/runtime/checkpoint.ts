/**
 * 检查点日志 —— 图 6/6 B「崩溃恢复：换一个 worker，从日志续跑」。
 *
 * 图的右半画的是：worker_A OOM 本地内存全丢 → 已提交日志 cp_01…cp_04 → worker_B 重启
 * 从检查点续跑 → 命中日志就返回已记录结果，不重复调用。这一层把这个机制做成可断言的对象：
 *
 *   cp_01 理解意图 ✓ / cp_02 读取偏好 ✓ / cp_03 搜索比价 ✓ / cp_04 已挂起等你确认
 *   前沿：尚无 s5 记录 → 批准后从 s4 继续，确认后才进入 s5
 *
 * 三条纪律（图里右下角「非确定性边界」）：
 *   ① 只有**确定性**步骤可回放（LLM 输出 / 工具结果 / 时钟 / 随机性在步骤边界只记一次）
 *   ② 新代码改了步骤顺序 ⇒ 老任务按老 workflowVersion 回放，不套新流程
 *   ③ 回放命中就返回原结果，不重调 —— 这是「副作用只发生一次」的关键
 */
import type { AuditLog } from './audit.js';
import type { Checkpoint } from './types.js';

export interface StepResult<T> {
  value: T;
  /** true = 来自检查点回放（没重新执行） */
  replayed: boolean;
}

export class CheckpointLog {
  private readonly steps: Checkpoint[] = [];
  private readonly now: () => number;

  constructor(
    private readonly audit: AuditLog,
    opts: { now?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
  }

  /**
   * 跑一步：命中已提交检查点就直接返回原结果（不重跑），否则执行并记录。
   * `deterministic=false` 的步骤（时钟/随机/外部时间敏感）只记录、不回放 —— 图里明确
   * 「在边界外读写时钟 → 回放报错」。
   */
  step<T>(
    step: string,
    input: string,
    workflowVersion: string,
    run: () => T,
    opts: { deterministic?: boolean } = {},
  ): StepResult<T> {
    const deterministic = opts.deterministic ?? true;
    const hit = this.steps.find(
      (c) => c.step === step && c.input === input && c.workflowVersion === workflowVersion,
    );

    if (!deterministic) {
      // 非确定性边界（时钟 / 随机 / LLM）：若该步骤已有固化结果，声明「非确定性」却又来复用它
      // 就是在边界外读写时钟 —— 必须显式报错，不能静默回放（图 6/6 右下角那条）。
      if (hit) {
        throw new Error(
          `步骤 ${step} 声明为非确定性，却命中了已固化的检查点 cp_${hit.seq} —— 图 6/6：边界外读写时钟 → 回放报错`,
        );
      }
      // 全新步骤：实时执行一次，但不固化（下一次仍实时执行，不假设可重放）
      const value = run();
      this.audit.append({
        traceId: step,
        actor: 'system',
        action: `非确定性步骤实时执行 ${step}`,
        decision: 'record',
        detail: { reason: '边界内一次性执行，不写检查点', workflowVersion },
      });
      return { value, replayed: false };
    }

    if (hit) {
      this.audit.append({
        traceId: hit.step,
        actor: 'system',
        action: `检查点命中 ${step}`,
        decision: 'record',
        detail: { reason: '回放已提交结果，不重复执行', seq: hit.seq, workflowVersion },
      });
      return { value: JSON.parse(hit.output) as T, replayed: true };
    }
    const value = run();
    const cp: Checkpoint = {
      seq: this.steps.length + 1,
      step,
      input,
      output: JSON.stringify(value),
      workflowVersion,
      at: this.now(),
    };
    this.steps.push(cp);
    this.audit.append({
      traceId: step,
      actor: 'system',
      action: `提交检查点 ${step}`,
      decision: 'record',
      detail: { reason: '步骤结果已落盘，崩溃后可回放', seq: cp.seq, workflowVersion },
    });
    return { value, replayed: false };
  }

  /** 模拟 worker_A 崩溃：内存态全丢，只剩已提交的检查点日志 */
  crash(): void {
    // 真实实现里 worker 进程整个没了；这里只保留 this.steps（日志是外部真值），不动它。
    this.audit.append({
      traceId: 'crash',
      actor: 'system',
      action: 'worker 崩溃',
      decision: 'record',
      detail: { reason: '本地内存全部丢失，改用已提交日志续跑', checkpoints: this.steps.length },
    });
  }

  /** 前沿：最后一个已提交步骤之后还没做什么（图里的「尚无 s5 记录」） */
  frontier(): string {
    return this.steps.at(-1)?.step ?? '(空)';
  }

  snapshot(): Checkpoint[] {
    return this.steps.map((c) => ({ ...c }));
  }
}
