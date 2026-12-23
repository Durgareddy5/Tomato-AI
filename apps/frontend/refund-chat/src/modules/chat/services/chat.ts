import { api, errorOf } from '@/api/client';
import { readSse } from '@/api/sse';

export interface Order {
  id: string;
  items: Array<{ name: string; qty: number }>;
  category: string;
  amount_inr: string;
  status: 'placed' | 'shipped' | 'delivered' | 'cancelled';
  final_sale: boolean;
  ordered_on: string | null;
  delivered_on: string | null;
  refund: { status: 'completed' | 'pending_human_approval'; amount_inr: string } | null;
}

export type FinalStatus = 'refunded' | 'not_eligible' | 'escalated' | 'needs_info';

export interface TranscriptMessage {
  turn: number;
  role: 'user' | 'assistant';
  content: string;
  status?: FinalStatus;
  overridden?: boolean;
  trace_id?: string;
}

export interface Step {
  turn: number;
  tool: string;
  decision: string;
  ok: boolean | null;
}

export interface Transcript {
  id: string;
  messages: TranscriptMessage[];
  steps: Step[];
}

/** The agent's progress events (refund-agent chat.routes.ts). */
export type TurnEvent =
  | { type: 'turn'; turn: number; traceId: string }
  | { type: 'thinking'; step: number }
  | { type: 'tool'; step: number; name: string; decision: string; ok: boolean; detail: string }
  | {
      type: 'final';
      turn: number;
      status: FinalStatus;
      message: string;
      overridden: boolean;
      trace_id: string;
    }
  | { type: 'error'; message: string };

export const listOrders = async () => (await api<{ orders: Order[] }>('/orders')).orders;
export const createConversation = () => api<{ id: string }>('/conversations', { body: {} });
export const getConversation = (id: string) => api<Transcript>(`/conversations/${id}`);

/** Sends one message; the answer streams back as events until the turn ends. */
export async function sendMessage(id: string, content: string, onEvent: (e: TurnEvent) => void) {
  const res = await fetch(`/api/conversations/${id}/messages`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ content }),
  });
  if (!res.ok || !res.body) throw await errorOf(res);
  await readSse(res.body, (e) => {
    try {
      onEvent(JSON.parse(e.data) as TurnEvent);
    } catch {
      // a malformed event is skipped: the stored transcript is the record
    }
  });
}
