/*
 * API 适配器：OpenAI 兼容的 Chat Completions 接口。
 * 三家都用同一种请求形状（Authorization: Bearer <key>），只是地址与模型不同：
 *   - ChatGPT  → api.openai.com
 *   - Gemini   → generativelanguage.googleapis.com 的 OpenAI 兼容层
 *   - 豆包     → 火山方舟 ark.cn-beijing.volces.com（model 填自己创建的接入点 ID）
 * 密钥只从 Orca 的 secrets 里读，绝不写日志。
 */
import C from '../council.js';

export const ENDPOINTS = {
  chatgpt: 'https://api.openai.com/v1/chat/completions',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  doubao: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions'
};

export function apiAdapter(memberId, options = {}) {
  const member = C.MEMBER_BY_ID[memberId];
  if (!member) throw new Error('未知的 AI 成员：' + memberId);
  const { model, apiKey, fetchImpl = globalThis.fetch, endpoint } = options;
  if (!apiKey) throw Object.assign(new Error(member.name + ' 缺少 API Key'), { code: 'NO_KEY' });
  if (!model || !String(model).trim()) {
    throw Object.assign(new Error(member.name + ' 缺少模型 ID'), { code: 'NO_MODEL' });
  }

  return {
    id: memberId,
    name: member.name,
    mode: 'api',
    async reply(messages, opts = {}) {
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      if (opts.signal) {
        if (opts.signal.aborted) controller.abort();
        else opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      const timer = setTimeout(() => controller.abort(), 180000);
      try {
        const response = await fetchImpl(endpoint || ENDPOINTS[memberId], {
          method: 'POST',
          redirect: 'error',
          signal: controller.signal,
          headers: {
            Authorization: 'Bearer ' + apiKey,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ model: String(model), messages, stream: false })
        });
        if (!response.ok) {
          const hint =
            response.status === 401
              ? '密钥无效'
              : response.status === 403
                ? '没有该模型权限'
                : response.status === 404
                  ? '模型 ID 不存在'
                  : response.status === 429
                    ? '额度或频率受限'
                    : '服务端错误';
          throw new Error('HTTP ' + response.status + ' ' + hint);
        }
        const data = await response.json();
        const choice = data && data.choices && data.choices[0];
        const text = choice && choice.message ? choice.message.content : '';
        if (typeof text !== 'string' || !text.trim()) throw new Error('接口返回了空内容');
        if (choice.finish_reason === 'length') return text.trim() + '\n\n（回复因长度上限被截断）';
        return text.trim();
      } finally {
        clearTimeout(timer);
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      }
    }
  };
}
