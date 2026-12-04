import type { Context } from 'koa';

/** 读取大小受限的 JSON 请求体，返回 undefined 供路由统一处理无效输入。 */
export async function readJson(ctx: Context): Promise<unknown> {
  if (!ctx.is('application/json')) return;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of ctx.req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > 32_768) {
        // 丢弃后续字节但保留连接，使路由仍能返回格式化的错误响应。
        ctx.req.resume();
        return;
      }
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return;
  }
}
