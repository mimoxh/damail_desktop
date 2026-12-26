/** 普通 JSON 和助手 SSE 共用。仅重发服务端明确在产生副作用前拒绝的请求，且只确认本次操作。 */
export async function budgetFetch(input: RequestInfo | URL, init: RequestInit, confirm: () => boolean) {
  const response = await fetch(input, init);
  if (response.status !== 409 || response.headers.get('X-DaMail-AI-Budget') !== 'exhausted' || init.signal?.aborted) return response;
  if (!confirm()) return response;
  const headers = new Headers(init.headers);
  headers.set('X-DaMail-AI-Budget', 'confirm');
  return fetch(input, { ...init, headers });
}
