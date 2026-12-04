import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { deleteDocument, importDocument } from '../knowledge/documents.ts';
import { closeGraph } from '../knowledge/graph.ts';
import { searchKnowledge } from '../knowledge/search.ts';

const base = process.env.WEB_URL || 'http://127.0.0.1:4120';
const business = process.env.BUSINESS_MOCK_BASE_URL || 'http://127.0.0.1:3000';
const thread = randomUUID();
const evidence: unknown[] = [];
const temporary: string[] = [];
type Turn = {
  mode: string;
  workflow?: string;
  messages: { role: string; content: string }[];
  debug: { intent?: string; steps?: { model: string }[]; tools?: { tool: string; result: unknown }[] }[];
  importedArticleId?: string;
};

async function post(id: string, payload: object, path = '', session: string = thread): Promise<Turn> {
  const response = await fetch(`${base}/api/chat/${session}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok) throw new Error(`${id}: HTTP ${response.status} ${await response.text()}`);
  const result = await response.json();
  evidence.push({ id, ...result });
  return result;
}
const send = (id: string, text: string, session?: string) => post(id, { text }, '', session);
const last = (turn: Turn) => turn.messages.at(-1)?.content ?? '';

try {
  const page = await fetch(base);
  assert(page.ok);
  assert.match(await page.text(), /调试明细/);
  const mug = await send('independent-category', '保温杯 C 可以放进洗碗机吗？');
  assert.match(last(mug), /不可|不能|不可以/);
  assert.match(last(mug), /\[MUG-C\]/);
  assert.equal(mug.debug[0].intent, 'knowledge');
  assert(mug.debug[0].steps?.some(({ model }) => model === 'qwen3.5:4b'));
  const multi = await send('multiple-intents', '查订单 DEMO-1002，再查物流', randomUUID());
  assert.deepEqual(multi.debug.map(({ tools }) => tools?.map(({ tool }) => tool)), [['lookup_order'], ['lookup_logistics']]);
  const joined = await send('joined-intents', '查 DEMO-1002 的订单和物流', randomUUID());
  assert.deepEqual(joined.debug.map(({ tools }) => tools?.map(({ tool }) => tool)), [['lookup_order'], ['lookup_logistics']]);
  const complaint = await send('complaint', '我要投诉 DEMO-1002 配送延误');
  const complaintId = /CMP-DEMO-\d+/.exec(last(complaint))?.[0];
  assert(complaintId);
  assert.match(last(await send('complaint-repeat', '我要投诉 DEMO-1002 配送延误')), new RegExp(complaintId));
  const record = await (await fetch(`${business}/api/v1/complaints/${complaintId}`)).json();
  assert.equal(record.data.orderId, 'DEMO-1002');
  assert.equal(record.data.status, '待处理');
  // Use a new eligible flow that is still waiting for confirmation when the human takes over.
  assert.equal((await send('pending-before-handoff', '请帮我申请 DEMO-1001 保价')).workflow, 'confirmation');
  assert.equal((await send('handoff-request', '转人工')).mode, 'requested');
  assert.equal((await post('takeover', { action: 'takeover' }, '/operator')).mode, 'human');
  const humanMessage = await send('paused-confirmation', '确认');
  assert.equal(humanMessage.messages.at(-1)?.role, 'user');
  assert.equal(humanMessage.workflow, 'confirmation');
  assert.deepEqual(humanMessage.debug, []);
  assert.equal((await fetch(`${business}/api/v1/orders/DEMO-1001/after-sales/price-protection/application`)).status, 404);
  const humanReply = await post('human-reply', { action: 'respond', text: '您好，我来核实这张订单。' }, '/operator');
  assert.equal(humanReply.messages.at(-1)?.role, 'human');
  const feedback = await post('human-feedback', {
    action: 'feedback', title: '保温杯 C 密封圈单独购买',
    content: '保温杯 C 的密封圈可以单独购买，配件型号为 MUG-C-RING。',
  }, '/operator');
  assert(feedback.importedArticleId);
  temporary.push(feedback.importedArticleId);
  const reused = await send('feedback-reused', '保温杯 C 密封圈可以单独购买吗？', randomUUID());
  assert(last(reused).includes(`[${feedback.importedArticleId}]`));
  assert.match(last(reused), /MUG-C-RING/);
  const article = 'DEMO-TEST-SPARE';
  temporary.push(article);
  await importDocument({
    id: article, title: '备用吸管 X 规格', content: '备用吸管 X 长度 21 厘米。', source: '导入验收',
    relations: [{ id: 'test-spare-length', subject: '备用吸管 X', predicate: '长度', object: '21 厘米', terms: ['备用吸管'] }],
  });
  const retrieved = await searchKnowledge('备用吸管 X 多长？');
  evidence.push({ id: 'import-search', ...retrieved });
  assert(retrieved.trace?.keywordHits.some(({ id }) => id === article));
  if (process.env.NEO4J_URL) assert(retrieved.trace?.graphHits.some(({ articleId }) => articleId === article));
  assert(retrieved.evidence.some(({ id }) => id === article));
  await deleteDocument(article);
  const removed = await searchKnowledge('备用吸管 X 多长？');
  evidence.push({ id: 'deleted-search', ...removed });
  assert(!removed.trace?.graphHits.some(({ articleId }) => articleId === article));
  assert(!removed.trace?.keywordHits.some(({ id }) => id === article));
  assert(!removed.evidence.some(({ id }) => id === article));
  console.log('Web：第二品类、多意图、投诉、接管冻结、反馈引用、直接导入与删除通过');
} finally {
  try {
    for (const id of temporary) await deleteDocument(id);
  } finally {
    await closeGraph();
    await mkdir('.local-rag/acceptance', { recursive: true });
    await writeFile('.local-rag/acceptance/web.json', JSON.stringify(evidence, null, 2) + '\n');
  }
}
