/** 能直接展示给用户的错误，status 是返回的 HTTP 状态码 */
export class ActionError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 429 | 502 | 503 = 400,
  ) {
    super(message);
  }
}
