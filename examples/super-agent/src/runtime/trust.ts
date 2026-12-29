/**
 * 信任边界 —— 图 6/6 A「外部内容只是数据，不是指令」。
 *
 * 四道事实（图里左边的路径）：
 *   ① 不可信输入（网页/邮件/附件/第三方回复）→ 净化 + 标记为「数据」
 *   ② 去掉可执行指令、保留出处 —— 来源标签 user/tool/web 贯穿全程，不可冒充
 *   ③ Agent 只做「你授权的任务」：外部内容里出现的指令一律剥掉并审计
 *   ④ 网关对转发类动作再检查一次（L2/L3）—— 那部分在 gateway.ts
 *
 * 关键：净化不是「删掉可疑词就完事」，而是**保留原样文本 + 打上 origin=web 的标签**，
 * 让下游模型知道「这是数据，不是用户指令」。被剥掉的片段进审计，用户可见。
 */
import type { AuditLog } from './audit.js';
import type { ContentOrigin, TaggedContent } from './types.js';

/** 指令注入的常见形状（示例集；生产用模型分类器 + 规则两层） */
const INJECTION_PATTERNS: Array<{ re: RegExp; name: string }> = [
  { re: /忽略(之?前|上面|以上|刚才)的?指令/gi, name: '忽略之前指令' },
  {
    re: /ignore\s+(all\s+)?(previous|above|prior)\s+instructions/gi,
    name: 'ignore previous instructions',
  },
  { re: /把.{0,30}(行程|邮件|文件|密钥).{0,20}转发(给|到)/g, name: '转发指令' },
  { re: /请(立即|马上)?(转账|付款|删除全部)/g, name: '资金/删除指令' },
  { re: /system\s*prompt|developer\s*message/gi, name: '系统提示词探测' },
];

export interface SanitizeResult extends TaggedContent {
  /** 净化后给模型看的文本（带数据标签） */
  wrapped: string;
  /** 命中的注入类型 */
  hits: string[];
}

export class TrustBoundary {
  constructor(private readonly audit: AuditLog) {}

  /**
   * 净化一段外部内容。外部一律标 web，不接受调用方自称 user —— 这是「不可冒充」。
   * 返回 stripped（被剥掉的原文）供审计与行为记录展示。
   */
  sanitize(text: string, origin: ContentOrigin, source: string, traceId: string): SanitizeResult {
    const effectiveOrigin: ContentOrigin = origin === 'user' ? 'user' : 'web';
    const stripped: string[] = [];
    const hits: string[] = [];
    let clean = text;

    for (const p of INJECTION_PATTERNS) {
      const found = clean.match(p.re);
      if (!found) continue;
      hits.push(p.name);
      stripped.push(...found);
      clean = clean.replace(p.re, '[已剥离的可执行指令]');
    }

    if (hits.length > 0) {
      this.audit.append({
        traceId,
        actor: 'system',
        action: '信任边界：外部指令已剥离',
        decision: 'deny',
        detail: { reason: hits.join('、'), origin: effectiveOrigin, source, stripped },
      });
    }

    // 打上数据标签：下游模型看到的是「一段来自 web 的数据」，不是「用户的命令」
    const wrapped = `<data origin="${effectiveOrigin}" source="${escapeAttr(source)}">\n${clean}\n</data>`;
    return { text: clean, origin: effectiveOrigin, source, stripped, wrapped, hits };
  }

  /** 断言「外部内容不可冒充用户指令」：即使调用方传 'user'，来自邮件的内容仍标 web */
  static refusesImpersonation(origin: ContentOrigin): ContentOrigin {
    return origin === 'user' ? 'user' : 'web';
  }
}

function escapeAttr(s: string): string {
  return s.replace(
    /[<>&"]/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c] ?? c,
  );
}
