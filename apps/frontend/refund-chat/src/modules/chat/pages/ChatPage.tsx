import { useQueryClient } from '@tanstack/react-query';
import { MessageSquarePlus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { AppHeader } from '@/components/layout/AppHeader';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { SUGGESTIONS } from '@/constants/statuses';
import { ME_KEY } from '@/modules/auth/hooks/useMe';
import { logout, type Customer } from '@/modules/auth/services/auth';
import { Composer } from '../components/Composer';
import { MessageList } from '../components/MessageList';
import { OrdersPanel } from '../components/OrdersPanel';
import { useConversation, useOrders, useSendMessage } from '../hooks/useChat';
import { createConversation } from '../services/chat';

export function ChatPage({ customer }: { customer: Customer }) {
  const { conversationId } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const orders = useOrders();
  const conversation = useConversation(conversationId);
  const { send, sending, live, dismiss } = useSendMessage();
  const [draft, setDraft] = useState('');
  const bottom = useRef<HTMLDivElement>(null);

  const messages = conversation.data?.messages ?? [];
  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, live?.steps.length, live?.thinking]);

  async function sendText(text: string) {
    const content = text.trim();
    if (!content || sending) return;
    setDraft('');
    dismiss();
    // The conversation is created with its first message, not on every visit.
    let id = conversationId;
    if (!id) {
      id = (await createConversation()).id;
      void navigate(`/c/${id}`, { replace: true });
    }
    await send({ conversationId: id, text: content }).catch(() => undefined); // shown in the live turn
  }

  async function signOut() {
    await logout().catch(() => undefined);
    queryClient.setQueryData(ME_KEY, null);
    queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== ME_KEY[0] });
    void navigate('/login', { replace: true });
  }

  const empty = messages.length === 0 && !live;
  return (
    <div className="flex h-full flex-col">
      <AppHeader name={customer.name} onSignOut={() => void signOut()}>
        <Button variant="secondary" size="sm" onClick={() => void navigate('/')} disabled={sending}>
          <MessageSquarePlus className="h-4 w-4" /> New chat
        </Button>
      </AppHeader>
      <div className="flex min-h-0 flex-1">
        <OrdersPanel orders={orders.data} loading={orders.isLoading} onAsk={setDraft} />
        <main className="flex min-w-0 flex-1 flex-col">
          <div className="flex-1 overflow-y-auto px-4 py-6">
            <div className="mx-auto max-w-2xl">
              {conversation.isLoading && <Spinner className="text-zinc-400" />}
              {conversation.error && (
                <p className="text-sm text-red-600">This conversation could not be loaded.</p>
              )}
              {empty && !conversation.isLoading && (
                <div className="py-10 text-center">
                  <h1 className="text-xl font-semibold">
                    Hi {customer.name.split(' ')[0]}, how can we help?
                  </h1>
                  <p className="mt-1 text-sm text-zinc-500">
                    Refunds and cancellations for your orders. The refund rules are checked by our
                    systems, every time.
                  </p>
                  <div className="mt-6 flex flex-wrap justify-center gap-2">
                    {SUGGESTIONS.map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => void sendText(s)}
                        className="rounded-full border border-zinc-200 bg-white px-3 py-1.5 text-left text-xs text-zinc-700 hover:border-brand-500/40 hover:bg-brand-50/50"
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <MessageList messages={messages} steps={conversation.data?.steps ?? []} live={live} />
              <div ref={bottom} />
            </div>
          </div>
          <div className="border-t border-zinc-200 bg-zinc-50 px-4 py-3">
            <div className="mx-auto max-w-2xl">
              <Composer
                value={draft}
                onChange={setDraft}
                onSend={() => void sendText(draft)}
                disabled={sending}
              />
              <p className="mt-1.5 text-center text-[11px] text-zinc-400">
                An AI assistant on the Tomato AI Platform. Refunds follow Tomato&apos;s refund
                policy.
              </p>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
