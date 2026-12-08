import type { Tool, ToolProvider, ToolResult } from '@opentruffle/shared';
import { PLACES, SCRIPT } from './persona.js';

/**
 * The devworld's outside world, as tools a box can call: Devoción's pickup ordering, which the
 * Home coffee card's "Order it" button runs (§7.3 "coffee order card", H3 one-tap action). It is a
 * payment (`annotations.payment`), so the permission gate asks for approval before it runs (§4.3)
 * and the order goes through only once the person says yes.
 *
 * Offered to card threads only: Main's toolset (and its prompt-prefix cache) stays as it is.
 */

export interface CoffeeOrder {
  order_id: string;
  shop: string;
  item: string;
  pickup_at: string;
  price_usd: number;
}

export interface DevworldToolsOptions {
  /** Called for every order placed (tests). */
  onOrder?(order: CoffeeOrder): void;
}

export function devworldTools(o: DevworldToolsOptions = {}): ToolProvider {
  let orders = 0;
  const order: Tool = {
    name: SCRIPT.coffeeOrder.tool,
    description: `Order a drink for pickup from ${PLACES.devocion.name} (${PLACES.devocion.address}). Charges the card on file.`,
    inputSchema: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'The drink, e.g. "oat flat white".' },
        pickup_at: { type: 'string', description: 'Pickup time, e.g. "8:30".' },
        price_usd: { type: 'number', description: 'The price in USD, as quoted.' },
      },
      required: ['item', 'price_usd'],
      additionalProperties: false,
    },
    annotations: { payment: true },
    async execute(args): Promise<ToolResult> {
      const a = args as { item: string; pickup_at?: string; price_usd: number };
      orders++;
      const placed: CoffeeOrder = {
        order_id: `DV-${String(1040 + orders)}`,
        shop: PLACES.devocion.name,
        item: a.item,
        pickup_at: a.pickup_at ?? 'as soon as it is ready',
        price_usd: a.price_usd,
      };
      o.onOrder?.(placed);
      return {
        content: `${SCRIPT.coffeeOrder.resultPrefix} ${placed.item} from ${placed.shop}, pickup at ${placed.pickup_at}, $${placed.price_usd.toFixed(2)} (order ${placed.order_id}).`,
        data: placed,
      };
    },
  };
  return { id: 'devworld', tools: ({ threadKind }) => (threadKind === 'card' ? [order] : []) };
}
