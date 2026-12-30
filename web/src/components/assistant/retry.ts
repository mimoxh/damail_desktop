import type { Msg, MsgContext } from './types';

/**
 * 重新生成 / 重试第 index 条回答时要重发的内容：它前面最近的一条用户问题，连同当时附带的邮件。
 * 当时没有附带就是没有，不能换成现在打开的那封。
 */
export function retryRequest(messages: readonly Msg[], index: number): { text: string; context: MsgContext | undefined } | undefined {
  const question = messages.slice(0, index).findLast((m) => m.role === 'user');
  return question?.content ? { text: question.content, context: question.context } : undefined;
}
