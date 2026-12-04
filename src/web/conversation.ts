import { RequestContext } from '@mastra/core/request-context';
import { afterSalesWorkflow, quoteStatus, confirmStatus, lookupAfterSalesApplication } from '../agents/workflows/after-sales.ts';
import type { AfterSalesKind } from '../business/after-sales/index.ts';
import { mastra } from '../mastra/index.ts';

type Run = Awaited<ReturnType<typeof afterSalesWorkflow.createRun>>;
type RunResult = Awaited<ReturnType<Run['start']>>;
type Message = { role: 'user' | 'assistant' | 'human'; content: string };
type Pending = { run: Run; state: 'order' | 'retry-quote' | 'confirmation' | 'retry-submit'; orderId?: string };
export type Conversation = {
  messages: Message[];
  pending?: Pending;
  lastApplication?: string;
  debug: unknown[];
  complaint?: { orderId?: string; description?: string };
  mode: 'ai' | 'requested' | 'human';
};

/** 保存 Mastra 暂停位置供下一轮续接。调试输出只包含步骤数据，不包含运行对象。 */
function applyWorkflowResult(session: Conversation, run: Run, result: RunResult): string {
  if (result.status === 'suspended') {
    const stepId = result.suspended[0]?.[0];
    const payload = stepId === 'quote'
      ? quoteStatus.parse(result.steps.quote?.suspendPayload)
      : confirmStatus.parse(result.steps.submit?.suspendPayload);
    session.pending = {
      run, state: payload.state,
      orderId: 'quote' in payload ? payload.quote.orderId : payload.orderId,
    };
    session.debug.push({ workflow: 'after-sales', step: stepId, ...payload });
    return payload.message;
  }
  session.pending = undefined;
  if (result.status !== 'success') return '售后流程未完成，请重新发起并核对申请状态。';
  const { application, message } = result.result;
  session.debug.push({ workflow: 'after-sales', ...result.result });
  session.lastApplication = application ? message : undefined;
  return message;
}

const findOrderId = (text: string) => /(?<![A-Z0-9-])DEMO-\d+\b/i.exec(text)?.[0].toUpperCase();
// 确认、取消和重试只接受单独指令，避免把普通对话误当成业务授权。
const isConfirm = (text: string) => /^(?:我)?确认[。！!\s]*$/.test(text);
const isCancel = (text: string) => /^取消[。！!\s]*$/.test(text);
const isRetry = (text: string) => /^重试[。！!\s]*$/.test(text);
const orderOnly = /^(?:订单号(?:是|为|[:：])?\s*)?DEMO-\d+[。！!\s]*$/i;

async function progressSale(session: Conversation, text: string) {
  const pending = session.pending;
  if (!pending) {
    if (isConfirm(text) || isRetry(text)) return session.lastApplication ?? '当前没有待确认或待重试的申请。';
    const orderId = findOrderId(text);
    const applicationId = /\b(RF|PP)-(DEMO-\d+)\b/i.exec(text);
    const query = /查|核实|进度|结果|状态/.test(text);
    if (query && (applicationId || /(?:退款|保价).*(申请|结果|进度|状态)/.test(text))) {
      const id = applicationId?.[2].toUpperCase() ?? orderId;
      const kind = applicationId ? (applicationId[1].toUpperCase() === 'RF' ? 'refund' : 'price-protection')
        : /保价/.test(text) ? 'price-protection' : 'refund';
      if (!id) return '请提供订单号或售后申请编号。';
      try {
        const record = await lookupAfterSalesApplication(kind, id);
        session.debug.push({ workflow: 'after-sales', action: 'lookup', application: record });
        return record ? `申请 ${record.id}，金额 ${(record.amountFen / 100).toFixed(2)} 元，状态：${record.status}。`
          : '未查到该订单的对应售后申请。';
      } catch {
        return '暂时无法查询售后申请，请稍后再试。';
      }
    }
    const action = /(?:请|帮我|我要|需要|申请|提交|办理)/.test(text)
      && !/政策|规则|资格|条件|进度|不要|不用|别帮/.test(text);
    const kinds: AfterSalesKind[] = [];
    if (/退款|退货/.test(text)) kinds.push('refund');
    if (/保价|补差/.test(text)) kinds.push('price-protection');
    if (!action || !kinds.length || (!orderId && /^(?:请)?(?:帮我)?查/.test(text))) return;
    if (kinds.length > 1) return '请先选择退款或保价，分别确认方案。';
    // 对既有订单的资格或条件咨询继续走只读查询，明确申请才启动售后流程。
    if (/查(?:询|一下)?|是否|能不能|能否/.test(text) && !/申请|提交|办理/.test(text)) return;
    const run = await mastra.getWorkflow('afterSalesWorkflow').createRun();
    return applyWorkflowResult(session, run, await run.start({ inputData: { kind: kinds[0], orderId } }));
  }
  // 已确认但结果未知时允许核实原申请，不能把取消当成撤销已受理记录。
  if (pending.state === 'retry-submit') {
    if (!isRetry(text) && !isConfirm(text)) return '提交结果仍待核实，请回复「重试」。';
    return applyWorkflowResult(session, pending.run, await pending.run.resume({
      step: 'submit', resumeData: { decision: 'confirm' },
    }));
  }
  if (pending.state === 'confirmation') {
    if (!isConfirm(text) && !isCancel(text)) return '方案等待确认。请单独回复「确认」或「取消」。';
    return applyWorkflowResult(session, pending.run, await pending.run.resume({
      step: 'submit', resumeData: { decision: isConfirm(text) ? 'confirm' : 'cancel' },
    }));
  }
  if (isCancel(text)) {
    session.pending = undefined;
    return '已取消本次流程。';
  }
  const orderId = orderOnly.test(text) ? findOrderId(text) : isRetry(text) ? pending.orderId : undefined;
  if (!orderId) return pending.state === 'order' ? '请单独回复订单号，例如 DEMO-1001。' : '请回复「重试」或提供订单号。';
  return applyWorkflowResult(session, pending.run, await pending.run.resume({ step: 'quote', resumeData: { orderId } }));
}

const requestHandoff = /^(?:请|麻烦)?(?:帮我)?(?:转(?:接)?人工(?:客服)?|我要找人工客服)[。！!\s]*$/;
const complaintRequest = /^(?:我想|我要|请|麻烦|帮我|请帮我)?(?:登记)?投诉(?:[：:\s]|DEMO-|订单|快递|客服|$)/i;

async function progressComplaint(session: Conversation, thread: string, text: string) {
  if (!session.complaint && !complaintRequest.test(text)) return;
  if (isCancel(text)) {
    session.complaint = undefined;
    return '已取消投诉登记。';
  }
  const pending = session.complaint ?? {};
  const orderId = findOrderId(text);
  if (orderId) pending.orderId = orderId;
  const description = text.replace(complaintRequest, '').replace(/(?:订单\s*)?DEMO-\d+/gi, '').replace(/^[\s，,：:]+/, '').trim();
  if (!isRetry(text) && !orderOnly.test(text) && description.length >= 2) pending.description = description;
  session.complaint = pending;
  if (!pending.orderId) return '请提供投诉关联的订单号。';
  if (!pending.description) return '请说明需要登记的投诉事项。';
  try {
    const response = await fetch(new URL('/api/v1/complaints', process.env.BUSINESS_MOCK_BASE_URL || 'http://127.0.0.1:3000'), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...pending, conversationId: thread }),
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 404) {
      pending.orderId = undefined;
      return '未找到该订单，请核对投诉关联的订单号。';
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { data } = await response.json();
    session.complaint = undefined;
    session.debug.push({ intent: 'complaint', tool: 'POST /api/v1/complaints', result: data });
    return `已登记模拟投诉 ${data.id}，关联订单 ${data.orderId}，当前待处理。`;
  } catch {
    return '投诉登记暂时不可用，请回复「重试」。';
  }
}

export async function answerTurn(session: Conversation, thread: string, text: string) {
  session.messages.push({ role: 'user', content: text });
  // 转人工请求和接管生效后只记录用户消息，无需调用模型或续接待处理的业务流程。
  if (session.mode !== 'ai') return;
  session.debug = [];
  if (requestHandoff.test(text)) {
    session.mode = 'requested';
    session.messages.push({ role: 'assistant', content: '已发起人工接管请求，等待坐席接手。' });
    return;
  }
  const active = session.pending
    ? await progressSale(session, text)
    : await progressComplaint(session, thread, text) ?? await progressSale(session, text);
  const reply = active ?? await answerReadIntents(session, thread, text);
  session.messages.push({ role: 'assistant', content: reply });
}

async function answerReadIntents(session: Conversation, thread: string, text: string) {
  const parts = text.split(/[，,；;。]\s*(?:并且|同时|再|另外|还想|还要)\s*|\s*(?:同时|再帮我|另外请)\s*|(?:和|以及|、)(?=(?:查询|查看|查一下|查)?(?:物流|运单|订单|退款资格|保价资格))/).map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2 || parts.length > 4) return generate(session, thread, text);
  const orderIds = [...new Set(text.match(/(?<![A-Z0-9-])DEMO-\d+\b/gi)?.map((id) => id.toUpperCase()))];
  const answers = [];
  for (const part of parts) {
    // 只有整句恰好出现一个订单号时才补给子问题。各子问题独立生成，避免串用其他查询结果。
    const needsId = /物流|运单|订单|退款资格|保价资格/.test(part);
    const request = /^(?:物流|运单|订单|退款资格|保价资格)/.test(part) ? `查询${part}` : part;
    const prompt = needsId && !findOrderId(part) && orderIds.length === 1 ? `${request}，订单号 ${orderIds[0]}` : request;
    answers.push(await generate(session, undefined, prompt));
  }
  return answers.join('\n\n');
}

async function generate(session: Conversation, thread: string | undefined, text: string) {
  const requestContext = new RequestContext();
  const result = await mastra.getAgent('supportAgent').generate(text, {
    memory: thread ? { thread, resource: thread } : undefined,
    requestContext,
  });
  session.debug.push({
    intent: requestContext.get('support.intent'),
    steps: result.steps.map(({ response }) => ({ model: response.modelId })),
    tools: result.toolResults.map(({ payload }) => ({ tool: payload.toolName, result: payload.result })),
  });
  return result.text;
}
