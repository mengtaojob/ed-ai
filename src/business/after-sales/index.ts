import { z } from 'zod';
import { findOrder } from '../orders/index.ts';

export const afterSalesKind = z.enum(['refund', 'price-protection']);
export type AfterSalesKind = z.infer<typeof afterSalesKind>;
export const orderNumber = z.string().regex(/^DEMO-\d+$/);
export const afterSalesQuote = z.object({
  orderId: orderNumber, kind: afterSalesKind, orderStatus: z.string(), eligible: z.boolean(),
  amountFen: z.number().int().nonnegative(), reason: z.string(),
});
export const afterSalesApplication = afterSalesQuote.extend({
  id: z.string(), status: z.literal('已受理'), submittedAt: z.string(),
});

// 模拟业务固定规则时钟，使课堂订单的退款和保价期限可以稳定复跑。
const demoTime = Date.parse('2026-11-25T09:00:00+08:00');
const day = 86_400_000;
const refundItemsIntact = new Set(['DEMO-1001']);
const sameChannelPrice: Record<string, number> = { 'PRINTER-A': 89900, 'INK-B': 15900 };

/** 根据当前 Mock 订单及商品数据计算资格和预估金额。所有货币运算使用整数分。 */
export function quoteAfterSales(kind: AfterSalesKind, orderId: string): z.infer<typeof afterSalesQuote> | undefined {
  const order = findOrder(orderId);
  if (!order) return;
  const base = { orderId, kind, orderStatus: order.status };
  if (kind === 'refund') {
    const days = (demoTime - Date.parse(order.deliveredAt ?? '')) / day;
    const eligible = order.status === '已签收' && days >= 0 && days <= 7 && refundItemsIntact.has(orderId);
    return {
      ...base, eligible, amountFen: eligible ? order.paidAmountFen : 0,
      reason: eligible ? '签收 7 天内，样例商品及配件齐全。' : '当前样例未满足签收期限及商品配件齐全的条件。',
    };
  }
  const age = (demoTime - Date.parse(order.placedAt)) / day;
  const price = sameChannelPrice[order.sku];
  const amount = order.paidAmountFen - price * order.quantity;
  const eligible = age >= 0 && age <= 7 && Number.isInteger(amount) && amount > 0;
  return {
    ...base, eligible, amountFen: eligible ? amount : 0,
    reason: eligible ? '下单 7 天内，同渠道同款降价。' : '当前样例无保价期内的同渠道同款差价。',
  };
}

/** 每个 Koa 实例各持有一份 Mock 账本，订单号与售后类型共同决定幂等键。 */
export function createAfterSalesLedger() {
  const records = new Map<string, z.infer<typeof afterSalesApplication>>();
  const key = (kind: AfterSalesKind, orderId: string) => `${kind}:${orderId}`;
  return {
    find: (kind: AfterSalesKind, orderId: string) => records.get(key(kind, orderId)),
    submit(kind: AfterSalesKind, orderId: string, amountFen: number) {
      const id = key(kind, orderId);
      // 同步完成查重、重算和写入，避免同进程内的并发请求重复受理。
      const existing = records.get(id);
      if (existing) return existing.amountFen === amountFen ? existing : undefined;
      const quote = quoteAfterSales(kind, orderId);
      if (!quote?.eligible || quote.amountFen !== amountFen) return;
      const prefix = kind === 'refund' ? 'RF' : 'PP';
      const application = { ...quote, id: `${prefix}-${orderId}`, status: '已受理' as const, submittedAt: new Date().toISOString() };
      records.set(id, application);
      return application;
    },
  };
}
