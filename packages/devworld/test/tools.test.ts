import type { ToolCtx } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { type CoffeeOrder, devworldTools, SCRIPT } from '../src/index.ts';

const ctx: ToolCtx = {
  runId: 'card:c1:order:1',
  threadId: 7,
  trigger: 'card',
  cardId: 'c1',
  signal: new AbortController().signal,
  progress: () => {},
};

describe('devworldTools', () => {
  it('offers the coffee order to card threads only, as a payment', () => {
    const p = devworldTools();
    expect(p.tools({ threadKind: 'main' })).toEqual([]);
    expect(p.tools({ threadKind: 'side' })).toEqual([]);
    const [order] = p.tools({ threadKind: 'card' });
    expect(order?.name).toBe(SCRIPT.coffeeOrder.tool);
    expect(order?.annotations).toEqual({ payment: true });
    expect(order?.inputSchema).toMatchObject({ required: ['item', 'price_usd'], additionalProperties: false });
  });

  it('places numbered orders and reports them', async () => {
    const placed: CoffeeOrder[] = [];
    const [order] = devworldTools({ onOrder: (o) => placed.push(o) }).tools({ threadKind: 'card' });
    const args = { item: SCRIPT.coffeeOrder.item, pickup_at: '8:30', price_usd: 6.5 };
    const first = await order!.execute(args, ctx);
    const second = await order!.execute({ item: 'cortado', price_usd: 5 }, ctx);
    expect(first.isError).toBeUndefined();
    expect(first.content).toBe(
      `${SCRIPT.coffeeOrder.resultPrefix} oat flat white from Devoción, pickup at 8:30, $6.50 (order DV-1041).`,
    );
    expect(second.data).toEqual({
      order_id: 'DV-1042',
      shop: 'Devoción',
      item: 'cortado',
      pickup_at: 'as soon as it is ready',
      price_usd: 5,
    });
    expect(placed.map((o) => o.order_id)).toEqual(['DV-1041', 'DV-1042']);
  });
});
