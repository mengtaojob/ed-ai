import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createApp } from '../business/api/app.ts';

const evidence: unknown[] = [];
const koa = createApp().listen(0, '127.0.0.1');
await once(koa, 'listening');
function port(server: typeof koa) {
  const address = server.address();
  assert(address && typeof address !== 'string');
  return address.port;
}
const business = `http://127.0.0.1:${port(koa)}`;
let failQuote = false;
let loseSubmissionResponse = false;
let submissions = 0;
const proxy = createServer(async (request, response) => {
  try {
    if (failQuote && request.url?.endsWith('/quote')) {
      response.writeHead(503).end();
      return;
    }
    const body = [];
    for await (const chunk of request) body.push(chunk);
    const result = await fetch(business + request.url, {
      method: request.method,
      ...(body.length > 0 && { body: Buffer.concat(body), headers: { 'content-type': 'application/json' } }),
    });
    if (request.method === 'POST' && request.url?.endsWith('/application')) {
      submissions++;
      if (loseSubmissionResponse) {
        loseSubmissionResponse = false;
        response.writeHead(503).end();
        return;
      }
    }
    response.writeHead(result.status, { 'content-type': 'application/json' }).end(await result.text());
  } catch {
    response.writeHead(503).end();
  }
}).listen(0, '127.0.0.1');
await once(proxy, 'listening');
const server = spawn(process.execPath, ['src/web/server.ts'], {
  env: { ...process.env, DEMO_PORT: '0', BUSINESS_MOCK_BASE_URL: `http://127.0.0.1:${port(proxy)}` },
  stdio: ['ignore', 'pipe', 'inherit'],
});
try {
  const ready = await Promise.race([
    once(server.stdout, 'data').then(([chunk]) => /http:\/\/127\.0\.0\.1:\d+/.exec(String(chunk))?.[0]),
    once(server, 'exit').then(() => undefined),
  ]);
  assert(ready, 'Web 未启动');
  const thread = randomUUID();
  async function chat(id: string, text: string, session = thread) {
    const response = await fetch(`${ready}/api/chat/${session}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`${id}: HTTP ${response.status} ${await response.text()}`);
    const data = await response.json();
    evidence.push({ id, text, ...data });
    console.log(id, data.messages.at(-1).content);
    return data;
  }
  const target = (kind: string) => `${business}/api/v1/orders/DEMO-1001/after-sales/${kind}/application`;
  async function application(kind: string, status = 200) {
    const response = await fetch(target(kind));
    assert.equal(response.status, status, kind);
    const data = await response.json();
    evidence.push({ kind, status, response: data });
    return data.data;
  }
  const invalid = await fetch(target('refund'), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ amountFen: 99900 }),
  });
  assert.equal(invalid.status, 400);
  assert.equal((await chat('refund-missing-id', '请帮我申请退款')).workflow, 'order');
  failQuote = true;
  assert.equal((await chat('refund-quote-outage', 'DEMO-1001')).workflow, 'retry-quote');
  failQuote = false;
  assert.equal((await chat('refund-quote-retry', '重试')).debug[0].quote.amountFen, 99900);
  assert.equal((await chat('refund-unclear', '我还在考虑')).workflow, 'confirmation');
  await application('refund', 404);
  assert.equal(submissions, 0);
  loseSubmissionResponse = true;
  assert.equal((await chat('refund-response-lost', '确认')).workflow, 'retry-submit');
  const committed = await application('refund');
  assert.equal(committed.id, 'RF-DEMO-1001');
  assert.deepEqual((await chat('refund-submit-retry', '重试')).debug[0].application, committed);
  const duplicates = await Promise.all([chat('refund-repeat-1', '确认'), chat('refund-repeat-2', '确认')]);
  assert(duplicates.every(({ messages }) => messages.at(-1).content.includes(committed.id)));
  assert.equal(submissions, 2, 'first POST and retry only');
  assert.deepEqual(await application('refund'), committed);
  assert.deepEqual((await chat('refund-query', '帮我查询申请 RF-DEMO-1001 的状态')).debug[0].application, committed);
  assert.equal((await chat('price-quote', '请帮我申请 DEMO-1001 的保价')).debug[0].quote.amountFen, 10000);
  await application('price-protection', 404);
  await chat('price-cancel', '取消');
  await application('price-protection', 404);
  assert.equal((await chat('price-quote-again', '请帮我申请 DEMO-1001 的保价')).workflow, 'confirmation');
  const price = await chat('price-confirm', '确认');
  assert.equal(price.debug[0].application.id, 'PP-DEMO-1001');
  assert.deepEqual(await application('price-protection'), price.debug[0].application);
  const denied = await chat('refund-ineligible', '我要申请 DEMO-1002 退款', randomUUID());
  assert.match(denied.messages.at(-1).content, /暂不符合/);
  assert.equal(submissions, 3);
} finally {
  server.kill();
  proxy.close();
  koa.close();
  await mkdir('.local-rag/acceptance', { recursive: true });
  await writeFile('.local-rag/acceptance/workflow.json', JSON.stringify(evidence, null, 2) + '\n');
}
