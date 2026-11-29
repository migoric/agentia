import type { Trace } from '../core/trace.js';
import { CONTEXT_BUDGET_EVENT, TOOL_INPUT_EVENT, TOOL_OUTPUT_EVENT } from '../core/trace.js';

/**
 * Agentia —— 挣扎信号（2026-11-28，Uber「papercut」的机器版）。
 *
 * RSI 的失败样本只来自 **eval 断言失败**。但有一类浪费永远进不了 eval 报告：
 * agent 自己卡住了（同一工具连错几次才成功 / 反复读同一段 / 压缩后立刻把刚压掉的
 * 又读回来），最后答案**还是对的** —— 门打勾，token 照烧。Uber 的数据里这类会话
 * 占最贵 20 个会话的 1/3。
 *
 * 不让模型"自觉上报"（不可靠、还要花一轮）；改由 trace 机械派生：三条信号都只看
 * `tool.input` / `tool.output` / `context.budget` 事件，纯函数、不联网。
 *
 * 口径（别改口径，harness 侧按它归因）：
 * - `toolErrors`：`tool.output` 里 `ok === false` 的事件数。
 * - `toolRecoveries`：**同一工具**连续失败后在同一 trace 内成功 —— 「挣扎后恢复」的
 *   回合数。按事件时间序对每个工具各维护一条失败连击，成功一到就结算。
 * - `repeatedInputs`：`(tool, input)` 完全重复的 `tool.input` 次数（不含首次）。
 *   input 是**截断后**的（缺省 2000 字符）—— 这是信号不是账单，长入参被截成同一前缀
 *   会被当成重复，可接受（它们本来就长得一样）。
 * - `rereadsAfterCompaction`：第一次 `context.budget` 之后，重新调用**压缩前**已调过的
 *   `(tool, input)` 的次数 —— 「压缩白做了」的直接证据。
 *
 * 事件按 `time` 稳定排序后扫描：tool.input 与 tool.output 可能记在不同 span 上
 * （HITL / timer 恢复段记在父 span），只按 span 数组序会错判先后。
 */

export interface StruggleSignals {
  readonly traceId: string;
  /** `tool.output` 里 ok=false 的事件数 */
  readonly toolErrors: number;
  /** 同一工具连续失败后成功的回合数 */
  readonly toolRecoveries: number;
  /** (tool, input) 完全重复的 tool.input 次数（不含首次） */
  readonly repeatedInputs: number;
  /** 第一次压缩之后，重新调用压缩前已调过的 (tool, input) 的次数 */
  readonly rereadsAfterCompaction: number;
}

interface TimedEvent {
  readonly time: number;
  readonly order: number;
  readonly name: string;
  readonly body: unknown;
}

function inputKey(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const b = body as Record<string, unknown>;
  if (typeof b.tool !== 'string' || typeof b.input !== 'string') return undefined;
  return `${b.tool}\u0000${b.input}`;
}

/** 从一条 Trace 派生挣扎信号（纯函数，无副作用） */
export function struggleSignals(trace: Trace): StruggleSignals {
  const events: TimedEvent[] = [];
  let order = 0;
  for (const span of trace.spans) {
    for (const e of span.events)
      events.push({ time: e.time, order: order++, name: e.name, body: e.body });
  }
  events.sort((a, b) => a.time - b.time || a.order - b.order);

  let toolErrors = 0;
  let toolRecoveries = 0;
  let repeatedInputs = 0;
  let rereadsAfterCompaction = 0;

  const failStreak = new Map<string, number>();
  const seenInputs = new Set<string>();
  const seenBeforeCompaction = new Set<string>();
  let compacted = false;

  for (const e of events) {
    if (e.name === CONTEXT_BUDGET_EVENT) {
      compacted = true;
      continue;
    }
    if (e.name === TOOL_INPUT_EVENT) {
      const key = inputKey(e.body);
      if (key === undefined) continue;
      if (seenInputs.has(key)) repeatedInputs++;
      else seenInputs.add(key);
      if (!compacted) seenBeforeCompaction.add(key);
      else if (seenBeforeCompaction.has(key)) rereadsAfterCompaction++;
      continue;
    }
    if (e.name !== TOOL_OUTPUT_EVENT) continue;
    const body = e.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || typeof body.tool !== 'string') continue;
    if (body.ok === false) {
      toolErrors++;
      failStreak.set(body.tool, (failStreak.get(body.tool) ?? 0) + 1);
    } else if ((failStreak.get(body.tool) ?? 0) > 0) {
      toolRecoveries++;
      failStreak.set(body.tool, 0);
    }
  }

  return {
    traceId: trace.traceId,
    toolErrors,
    toolRecoveries,
    repeatedInputs,
    rereadsAfterCompaction,
  };
}
