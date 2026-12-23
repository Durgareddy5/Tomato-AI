import { Package } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Spinner } from '@/components/ui/spinner';
import { ORDER_STATUS } from '@/constants/statuses';
import { formatDay, formatInr } from '@/utils/format';
import type { Order } from '../services/chat';

function refundBadge(order: Order) {
  if (order.refund?.status === 'completed') return <Badge tone="green">Refunded</Badge>;
  if (order.refund?.status === 'pending_human_approval')
    return <Badge tone="amber">Awaiting approval</Badge>;
  const s = ORDER_STATUS[order.status];
  return s ? <Badge tone={s.tone}>{s.label}</Badge> : null;
}

/** The customer's orders: what the agent can see, and a quick way to ask about one. */
export function OrdersPanel({
  orders,
  loading,
  onAsk,
}: {
  orders: Order[] | undefined;
  loading: boolean;
  onAsk: (text: string) => void;
}) {
  return (
    <aside className="hidden w-80 shrink-0 flex-col border-r border-zinc-200 bg-white lg:flex">
      <h2 className="flex items-center gap-2 px-4 pt-4 pb-2 text-sm font-semibold text-zinc-700">
        <Package className="h-4 w-4" /> Your orders
      </h2>
      <div className="flex-1 space-y-2 overflow-y-auto px-3 pb-4">
        {loading && <Spinner className="m-4 text-zinc-400" />}
        {orders?.map((o) => (
          <button
            key={o.id}
            type="button"
            onClick={() => onAsk(`I'd like help with order ${o.id}.`)}
            className="w-full rounded-xl border border-zinc-200 p-3 text-left transition hover:border-brand-500/40 hover:bg-brand-50/40"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-xs text-zinc-500">{o.id}</span>
              {refundBadge(o)}
            </div>
            <p className="mt-1 text-sm font-medium">{o.items.map((i) => i.name).join(', ')}</p>
            <p className="mt-0.5 text-xs text-zinc-500">
              {formatInr(o.amount_inr)}
              {o.delivered_on
                ? ` · delivered ${formatDay(o.delivered_on)}`
                : ` · ordered ${formatDay(o.ordered_on)}`}
              {o.final_sale && ' · final sale'}
            </p>
          </button>
        ))}
      </div>
    </aside>
  );
}
