import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Message, ModelClient } from '../../src/index.js';
import { parseTaskRecord, runAgent, scriptedClient, serializeTaskRecord } from '../../src/index.js';
import type { TaskRecord } from '../../src/index.js';

function msgOf(thinking: string, text: string): Message {
  return {
    id: 'm_th',
    type: 'message',
    role: 'assistant',
    model: 'm',
    stop_reason: 'end_turn',
    usage: { input_tokens: 4, output_tokens: 8 },
    content: [
      { type: 'thinking', thinking, signature: '' },
      { type: 'text', text },
    ],
  } as unknown as Message;
}

/** 模拟支持 thinking 事件的 ModelClient：流式吐出思考与正文增量 */
function streamingClient(onEvent?: (event: string) => void): ModelClient {
  return {
    messages: {
      stream() {
        let thCb: ((d: string) => void) | undefined;
        let txCb: ((d: string) => void) | undefined;
        return {
          on(event: 'text' | 'thinking', cb: (d: string) => void) {
            onEvent?.(event);
            if (event === 'thinking') thCb = cb;
            else txCb = cb;
          },
          async finalMessage(): Promise<Message> {
            thCb?.('先分析');
            thCb?.('再结论');
            txCb?.('最终答案');
            return msgOf('先分析再结论', '最终答案');
          },
        };
      },
    },
  };
}

describe('onThinking 思考流式回调（引擎与存储契约）', () => {
  it('runAgent 把思考增量喂给 onThinking、正文喂给 onText，两者互不串台', async () => {
    const th: string[] = [];
    const tx: string[] = [];
    const r = await runAgent({
      client: streamingClient(),
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      onThinking: (d) => th.push(d),
      onText: (d) => tx.push(d),
    });
    assert.equal(r.stopReason, 'end_turn');
    assert.deepEqual(th, ['先分析', '再结论']);
    assert.deepEqual(tx, ['最终答案']);
  });

  it('onThinking 回调抛错不影响 run，run 照常 end_turn', async () => {
    let calls = 0;
    const r = await runAgent({
      client: streamingClient(),
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      onThinking: () => {
        calls += 1;
        throw new Error('observer crashed');
      },
    });
    assert.equal(calls, 2);
    assert.equal(r.stopReason, 'end_turn');
  });

  it('旧自定义 client 的 on() 对未知事件抛错：引擎吞掉并降级，正文流式仍正常', async () => {
    const base = streamingClient();
    const legacy: ModelClient = {
      messages: {
        stream(params) {
          const inner = base.messages.stream(params);
          return {
            on(event, cb) {
              if (event !== 'text') throw new Error('unsupported stream event');
              inner.on('text', cb);
            },
            finalMessage: () => inner.finalMessage(),
          };
        },
      },
    };
    const tx: string[] = [];
    const r = await runAgent({
      client: legacy,
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      onThinking: () => {
        throw new Error('should never be called');
      },
      onText: (d) => tx.push(d),
    });
    assert.equal(r.stopReason, 'end_turn');
    assert.deepEqual(tx, ['最终答案']);
  });

  it('scriptedClient 的 thinking 内容块经 on("thinking") 与 onThinking 下发', async () => {
    const client = scriptedClient([
      {
        id: 'm_th',
        type: 'message',
        role: 'assistant',
        model: 'm',
        stop_reason: 'end_turn',
        usage: { input_tokens: 4, output_tokens: 8 },
        content: [
          { type: 'thinking', thinking: '脚本思考一' },
          { type: 'text', text: '脚本正文' },
        ],
      },
    ]);
    const th: string[] = [];
    const tx: string[] = [];
    const r = await runAgent({
      client,
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      onThinking: (d) => th.push(d),
      onText: (d) => tx.push(d),
    });
    assert.equal(r.stopReason, 'end_turn');
    assert.deepEqual(th, ['脚本思考一']);
    assert.deepEqual(tx, ['脚本正文']);
  });

  it('serializeTaskRecord 落库剥离 onThinking 函数引用，parseTaskRecord 可正常还原纯数据', () => {
    const onThinking = (): void => {};
    const rec = {
      taskId: 't_th_strip',
      status: 'queued',
      createdAt: Date.now(),
      spec: {
        messages: [{ role: 'user', content: 'hi' }],
        options: { onThinking, labels: { env: 'test' } },
      },
    } as unknown as TaskRecord;
    const json = serializeTaskRecord(rec);
    assert.ok(!json.includes('onThinking'), '序列化 JSON 不得含函数回调键');
    const back = parseTaskRecord(json) as TaskRecord;
    assert.equal(back.spec.options?.onThinking, undefined);
    assert.equal(back.spec.options?.labels?.env, 'test');
  });
});
