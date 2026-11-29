import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { struggleSignals } from '../../src/index.js';
import type { Span, SpanEvent, Trace } from '../../src/index.js';

/**
 * 挣扎信号 —— 「答案对了但过程很费劲」的机械证据。
 * eval 断言抓不到这类浪费（断言是过的），所以单独从 trace 派生。
 */

function span(spanId: string, events: SpanEvent[], startedAt = 1000): Span {
  return {
    traceId: 't-1',
    spanId,
    parentSpanId: 'root',
    kind: 'llm.turn',
    name: 'm',
    startedAt,
    endedAt: startedAt + 100,
    status: 'ok',
    attributes: {},
    events,
  };
}

function traceWith(spans: Span[]): Trace {
  return {
    traceId: 't-1',
    rootSpanId: 'root',
    status: 'ok',
    totalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
    spans: [
      {
        traceId: 't-1',
        spanId: 'root',
        parentSpanId: null,
        kind: 'run',
        name: 'agent.run',
        startedAt: 0,
        endedAt: 5000,
        status: 'ok',
        attributes: {},
        events: [],
      },
      ...spans,
    ],
  };
}

const tin = (time: number, tool: string, input: string): SpanEvent => ({
  time,
  name: 'tool.input',
  body: { tool, tool_use_id: `${tool}-${time}`, input },
});
const tout = (time: number, tool: string, ok: boolean): SpanEvent => ({
  time,
  name: 'tool.output',
  body: { tool, tool_use_id: `${tool}-${time}`, ok, durationMs: 1 },
});
const compact = (time: number): SpanEvent => ({
  time,
  name: 'context.budget',
  body: { from: 40, to: 10 },
});

describe('struggleSignals：挣扎四读数', () => {
  it('同一工具连错两次后成功 → toolErrors=2, toolRecoveries=1；另一工具的失败不混进来', () => {
    const s = struggleSignals(
      traceWith([
        span('t1', [
          tout(1, 'bash', false),
          tout(2, 'bash', false),
          tout(3, 'bash', true),
          tout(4, 'grep', false),
        ]),
      ]),
    );
    assert.equal(s.toolErrors, 3);
    assert.equal(s.toolRecoveries, 1, 'grep 失败后没成功，不算恢复');
    assert.equal(s.repeatedInputs, 0);
    assert.equal(s.rereadsAfterCompaction, 0);
  });

  it('工具 A 失败、工具 B 失败、A 成功：连击按工具各算各的', () => {
    const s = struggleSignals(
      traceWith([
        span('t1', [
          tout(1, 'a', false),
          tout(2, 'b', false),
          tout(3, 'a', true),
          tout(4, 'b', true),
        ]),
      ]),
    );
    assert.equal(s.toolRecoveries, 2);
  });

  it('(tool, input) 完全重复才算 repeatedInputs；同工具不同入参不算', () => {
    const s = struggleSignals(
      traceWith([
        span('t1', [
          tin(1, 'read', '{"path":"a.ts"}'),
          tin(2, 'read', '{"path":"a.ts"}'),
          tin(3, 'read', '{"path":"b.ts"}'),
          tin(4, 'read', '{"path":"a.ts"}'),
        ]),
      ]),
    );
    assert.equal(s.repeatedInputs, 2, '第二次与第三次读 a.ts 各算一次重复');
  });

  it('压缩后重新读压缩前的同一段 → rereadsAfterCompaction；压缩前的重复不计入', () => {
    const s = struggleSignals(
      traceWith([
        span('t1', [
          tin(1, 'read', '{"path":"a.ts"}'),
          tin(2, 'read', '{"path":"a.ts"}'),
          compact(3),
        ]),
        span('t2', [tin(10, 'read', '{"path":"a.ts"}'), tin(11, 'read', '{"path":"c.ts"}')], 2000),
      ]),
    );
    assert.equal(s.rereadsAfterCompaction, 1, '压缩后读回 a.ts 算一次；c.ts 压缩前没读过');
    assert.equal(s.repeatedInputs, 2, '总重复 = 压缩前 1 次 + 压缩后 1 次');
  });

  it('按事件 time 排序而不是按 span 数组序：压缩写在后面的 span 里也能拦住前面的重读', () => {
    // span 数组序：t2（重读，time=5）在前，t1（压缩，time=3）在后 —— 若按数组序扫，
    // 压缩标记会晚于重读出现，rereadsAfterCompaction 会漏成 0。
    const s = struggleSignals(
      traceWith([
        span('t2', [tin(5, 'read', '{"path":"a.ts"}')], 2000),
        span('t1', [tin(1, 'read', '{"path":"a.ts"}'), compact(3)], 1000),
      ]),
    );
    assert.equal(s.rereadsAfterCompaction, 1);
  });

  it('畸形 body（没 tool 名 / input 不是字符串）不计入任何读数', () => {
    const s = struggleSignals(
      traceWith([
        span('t1', [
          { time: 1, name: 'tool.input', body: { tool: 'read', input: 42 } },
          { time: 2, name: 'tool.output', body: { ok: false } },
          { time: 3, name: 'tool.output', body: null },
        ]),
      ]),
    );
    assert.deepEqual(s, {
      traceId: 't-1',
      toolErrors: 0,
      toolRecoveries: 0,
      repeatedInputs: 0,
      rereadsAfterCompaction: 0,
    });
  });

  it('空 trace → 全 0，不抛错', () => {
    const s = struggleSignals(traceWith([]));
    assert.equal(s.toolErrors, 0);
    assert.equal(s.traceId, 't-1');
  });
});
