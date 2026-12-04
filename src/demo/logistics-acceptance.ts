import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';

const endpoint = new URL('/api/agents/support-agent/generate', process.env.MASTRA_URL || 'http://127.0.0.1:4111');
const thread = randomUUID();
const output = '.local-rag/acceptance';
await mkdir(output, { recursive: true });

async function turn(id: string, messages: string) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages, memory: { thread, resource: thread } }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${await response.text()}`);
  const answer = await response.json();
  await writeFile(`${output}/mlx-${id}.json`, JSON.stringify(answer, null, 2) + '\n');
  assert(answer.steps.length > 0);
  for (const step of answer.steps) {
    const body = step.request.body;
    assert.equal((typeof body === 'string' ? JSON.parse(body) : body).model, 'default_model');
  }
  console.log(id, answer.text);
  return answer;
}

if (process.argv.includes('--failure')) {
  const failed = await turn('unavailable', '帮我查 DEMO-1002 的物流');
  assert.equal(failed.toolResults[0].payload.result.code, 'BUSINESS_UNAVAILABLE');
  assert.match(failed.text, /暂|稍后|不可用|失败/);
  assert.doesNotMatch(failed.text, /等待派送|已签收/);
} else {
  const followup = await turn('missing-order', '我的快递现在到哪里了，傍晚之前能送到吗？');
  assert.match(followup.text, /订单号/);
  assert.deepEqual(followup.toolCalls, []);
  const lookup = await turn('supplied-order', 'DEMO-1002');
  assert.deepEqual(lookup.toolCalls.map(({ payload }: { payload: { toolName: string; args: unknown } }) => ({ toolName: payload.toolName, args: payload.args })), [
    { toolName: 'lookup_logistics', args: { recordId: 'DEMO-1002' } },
  ]);
  assert.equal(lookup.toolResults[0].payload.result.code, 'OK');
  assert.match(lookup.text, /配送站|等待派送/);
  const eta = await turn('without-eta', '请查 DEMO-1002 的物流，今天傍晚之前能送到吗？');
  assert.equal(eta.toolResults[0].payload.result.code, 'OK');
  assert.match(eta.text, /没有|未提供|暂无|无法确认|无法确定|无法提供|没有具体|不能确定/);
  assert.doesNotMatch(eta.text, /预计(会|将)?(在)?今天傍晚|保证.*送到/);
}
