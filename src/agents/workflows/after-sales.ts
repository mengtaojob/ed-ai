import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { afterSalesApplication, afterSalesKind, afterSalesQuote, orderNumber } from '../../business/after-sales/index.ts';

const inputSchema = z.object({ kind: afterSalesKind, orderId: orderNumber.optional() });
export const quoteStatus = z.object({
  state: z.enum(['order', 'retry-quote']), message: z.string(), orderId: orderNumber.optional(),
});
export const confirmStatus = z.object({ state: z.enum(['confirmation', 'retry-submit']), message: z.string(), quote: afterSalesQuote });
const resultSchema = z.object({ message: z.string(), application: afterSalesApplication.optional() });

/** 业务规则和申请记录由 Koa 维护。保留 4xx 状态供流程区分未找到和报价变化。 */
async function callBusiness(path: string, body?: object) {
  const url = new URL('/api/v1' + path, process.env.BUSINESS_MOCK_BASE_URL || 'http://127.0.0.1:3000');
  const response = await fetch(url, {
    signal: AbortSignal.timeout(5_000),
    ...(body && {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }),
  });
  if (response.status >= 500) throw new Error(`业务 HTTP ${response.status}`);
  return { status: response.status, data: (await response.json()).data as unknown };
}

/** 通过独立的只读请求核实申请。提交成功和用户主动查询使用同一接口。 */
export async function lookupAfterSalesApplication(kind: z.infer<typeof afterSalesKind>, orderId: string) {
  const result = await callBusiness(`/orders/${orderNumber.parse(orderId)}/after-sales/${kind}/application`);
  return result.status === 404 ? undefined : afterSalesApplication.parse(result.data);
}

// 缺号时等待用户补号。报价服务不可用时保存已知订单号，方便在同一运行中重试。
const quoteStep = createStep({
  id: 'quote',
  inputSchema,
  outputSchema: afterSalesQuote,
  suspendSchema: quoteStatus,
  resumeSchema: z.object({ orderId: orderNumber }),
  execute: async ({ inputData, resumeData, suspend }) => {
    const id = resumeData?.orderId ?? inputData.orderId;
    if (!id) return suspend({ state: 'order', message: '请提供订单号，例如 DEMO-1001。' });
    try {
      const result = await callBusiness(`/orders/${id}/after-sales/${inputData.kind}/quote`);
      if (result.status === 404) return suspend({ state: 'order', message: '未找到该订单，请核对并重新提供订单号。' });
      return afterSalesQuote.parse(result.data);
    } catch {
      return suspend({ state: 'retry-quote', orderId: id, message: '暂时无法查询订单。回复「重试」可再次查询。' });
    }
  },
});

// 先暂停并把报价交给用户。只有收到明确确认后，才向 Koa 发送提交请求。
const submitStep = createStep({
  id: 'submit',
  inputSchema: afterSalesQuote,
  outputSchema: resultSchema,
  suspendSchema: confirmStatus,
  resumeSchema: z.object({ decision: z.enum(['confirm', 'cancel']) }),
  execute: async ({ inputData: quote, resumeData, suspend }) => {
    const label = quote.kind === 'refund' ? '退款' : '保价补差';
    const yuan = (quote.amountFen / 100).toFixed(2);
    if (!quote.eligible) return { message: `${quote.orderId}（${quote.orderStatus}）暂不符合${label}条件。${quote.reason}` };
    if (!resumeData) {
      return suspend({ state: 'confirmation', quote, message:
        `${quote.orderId}（${quote.orderStatus}）可模拟${label} ${yuan} 元。${quote.reason} 回复「确认」提交，或回复「取消」。` });
    }
    if (resumeData.decision === 'cancel') return { message: '已取消本次流程。' };
    const path = `/orders/${quote.orderId}/after-sales/${quote.kind}/application`;
    try {
      const submitted = await callBusiness(path, { confirmed: true, amountFen: quote.amountFen });
      if (submitted.status === 409) return { message: '业务方案已变化，请重新发起申请。' };
      const application = afterSalesApplication.parse(submitted.data);
      const verified = await lookupAfterSalesApplication(quote.kind, quote.orderId);
      if (verified?.id !== application.id) throw new Error('申请核实不一致');
      return { application: verified, message: `已核实模拟${label}申请 ${verified.id}，金额 ${yuan} 元，状态：${verified.status}。` };
    } catch {
      // 响应中断时，申请可能已经落账。重试原方案，由 Koa 复用同订单同类型的记录。
      return suspend({ state: 'retry-submit', quote, message: '暂时无法确认提交结果。回复「重试」可核实或补交同一笔申请。' });
    }
  },
});

export const afterSalesWorkflow = createWorkflow({
  id: 'after-sales',
  inputSchema,
  outputSchema: resultSchema,
}).then(quoteStep).then(submitStep).commit();
