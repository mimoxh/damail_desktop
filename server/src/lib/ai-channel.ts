import type { AiConfig } from '../services/ai.js';

/**
 * 渠道填得够不够发起请求，和 services/ai.ts 里创建客户端的要求一致：
 * Anthropic 必须有 API Key；OpenAI 兼容接口必须有 Base URL，Key 可以不填（如本机的 Ollama）
 */
export function channelUsable(c: Pick<AiConfig, 'provider' | 'apiKey' | 'baseUrl'>) {
  return Boolean(c.provider === 'anthropic' ? c.apiKey : c.baseUrl);
}
