import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { getConversation, listOrders, sendMessage, type TurnEvent } from '../services/chat';

export interface LiveStep {
  key: string;
  name: string;
  ok: boolean;
  decision: string;
  detail: string;
}

/** The turn being answered right now: what the customer sent and the agent's steps so far. */
export interface LiveTurn {
  text: string;
  thinking: boolean;
  steps: LiveStep[];
  error: string | null;
}

export const ordersKey = ['orders'] as const;
export const conversationKey = (id: string) => ['conversation', id] as const;

export const useOrders = () => useQuery({ queryKey: ordersKey, queryFn: listOrders });

export function useConversation(id: string | undefined) {
  return useQuery({
    queryKey: conversationKey(id ?? ''),
    queryFn: () => getConversation(id!),
    enabled: Boolean(id),
  });
}

/**
 * Sends a message and follows the agent live. When the turn ends the
 * stored transcript (the server's record) is reloaded, and so are the
 * orders: a refund changes them.
 */
export function useSendMessage() {
  const queryClient = useQueryClient();
  const [live, setLive] = useState<LiveTurn | null>(null);

  const mutation = useMutation({
    mutationFn: async ({ conversationId, text }: { conversationId: string; text: string }) => {
      setLive({ text, thinking: true, steps: [], error: null });
      await sendMessage(conversationId, text, (event: TurnEvent) => {
        setLive((prev) => (prev ? apply(prev, event) : prev));
      });
    },
    onSettled: async (_data, error, { conversationId }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: conversationKey(conversationId) }),
        queryClient.invalidateQueries({ queryKey: ordersKey }),
      ]);
      // Keep the turn on screen only to show what went wrong.
      setLive((prev) => {
        if (error && prev) return { ...prev, thinking: false, error: error.message };
        return prev?.error ? prev : null;
      });
    },
  });
  return {
    send: mutation.mutateAsync,
    sending: mutation.isPending,
    live,
    dismiss: () => setLive(null),
  };
}

function apply(turn: LiveTurn, event: TurnEvent): LiveTurn {
  switch (event.type) {
    case 'thinking':
      return { ...turn, thinking: true };
    case 'tool':
      return {
        ...turn,
        steps: [
          ...turn.steps,
          {
            key: `${event.step}-${turn.steps.length}`,
            name: event.name,
            ok: event.ok,
            decision: event.decision,
            detail: event.detail,
          },
        ],
      };
    case 'final':
      return { ...turn, thinking: false };
    case 'error':
      return { ...turn, thinking: false, error: event.message };
    default:
      return turn;
  }
}
