import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import Koa from 'koa';
import Router, { type RouterContext } from '@koa/router';
import { z } from 'zod';
import { answerTurn, type Conversation } from './conversation.ts';
import { readJson } from '../business/api/json.ts';
import { importDocument } from '../knowledge/documents.ts';

const app = new Koa();
const routes = new Router();
const sessions = new Map<string, Conversation>();
const locks = new Map<string, Promise<void>>();
const message = z.object({ text: z.string().trim().min(1).max(2000) });
const action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('takeover') }),
  z.object({ action: z.literal('respond'), text: message.shape.text }),
  z.object({
    action: z.literal('feedback'),
    title: z.string().trim().min(1).max(100),
    content: z.string().trim().min(1).max(1500),
  }),
]);

// API 只返回页面需要的消息、调试数据和状态，Workflow 运行对象保留在服务器。
function snapshot({ messages, debug, mode, pending }: Conversation) {
  return { messages, debug, mode, workflow: pending?.state };
}

/** 同一会话的消息和坐席操作按请求顺序处理。不同会话可以并行。 */
async function withSession(ctx: RouterContext, run: (session: Conversation, id: string) => Promise<void>) {
  const id = z.uuid().safeParse(ctx.params.id);
  if (!id.success) {
    ctx.status = 400;
    return;
  }
  const thread = id.data;
  const session = sessions.get(thread) ?? { messages: [], debug: [], mode: 'ai' };
  sessions.set(thread, session);
  const turn = (locks.get(thread) ?? Promise.resolve()).then(() => run(session, thread));
  const lock = turn.catch(() => {});
  locks.set(thread, lock);
  try {
    await turn;
    ctx.body ??= snapshot(session);
  } catch (error) {
    console.error('[demo chat]', error);
    ctx.status = 503;
    ctx.body = { error: '客服服务暂时不可用，请稍后重试。' };
  } finally {
    if (locks.get(thread) === lock) locks.delete(thread);
  }
}

routes.get('/', async (ctx) => {
  ctx.type = 'html';
  ctx.body = await readFile(new URL('./index.html', import.meta.url), 'utf8');
});
routes.get('/api/chat/:id', (ctx) => withSession(ctx, async () => {}));
routes.post('/api/chat/:id', async (ctx) => {
  const input = message.safeParse(await readJson(ctx));
  if (!input.success) {
    ctx.status = 400;
    ctx.body = { error: '需要有效消息。' };
    return;
  }
  await withSession(ctx, (session, thread) => answerTurn(session, thread, input.data.text));
});
routes.post('/api/chat/:id/operator', async (ctx) => {
  const input = action.safeParse(await readJson(ctx));
  if (!input.success) {
    ctx.status = 400;
    ctx.body = { error: '需要有效的坐席操作。' };
    return;
  }
  await withSession(ctx, async (session) => {
    const next = input.data;
    if (next.action === 'takeover') {
      session.mode = 'human';
    } else if (session.mode !== 'human') {
      ctx.status = 409;
      ctx.body = { error: '请先接管会话。' };
    } else if (next.action === 'respond') {
      session.messages.push({ role: 'human', content: next.text });
    } else {
      const { title, content } = next;
      // 只导入坐席明确填写的可复用资料。同标题和正文产生同一个资料 ID。
      const id = 'FEEDBACK-' + createHash('sha256').update(JSON.stringify([title, content])).digest('hex').slice(0, 16).toUpperCase();
      await importDocument({ id, title, content, source: '人工客服反馈' });
      ctx.body = { ...snapshot(session), importedArticleId: id };
    }
  });
});

app.use(routes.routes()).use(routes.allowedMethods());
const port = Number(process.env.DEMO_PORT ?? 4120);
const server = app.listen(port, '127.0.0.1', () => {
  const address = server.address();
  if (address && typeof address !== 'string') console.log(`Web 客服演示 http://127.0.0.1:${address.port}`);
});
