import { Errors, parseRequest } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import { Router, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import type { AgentEvent } from '../agent/agent';
import { requireJson } from '../auth/auth.routes';
import { MAX_USER_MESSAGE, type ChatService } from './chat.service';

const conversationId = z.uuid();
const messageBody = z.object({ content: z.string().trim().min(1).max(MAX_USER_MESSAGE) }).strict();

/** A malformed id is "not found", like an id that is not yours. */
function idOf(raw: unknown): string {
  const parsed = conversationId.safeParse(raw);
  if (!parsed.success) throw Errors.notFound('Conversation not found.', 'conversation_not_found');
  return parsed.data;
}

const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/** One Server-Sent Event; a closed connection is skipped, never an error. */
function send(res: Response, event: string, data: unknown) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * The chat API (all behind requireCustomer: req.customer is the only
 * customer id used). A message's answer streams as Server-Sent Events:
 * `turn`, then `thinking` and `tool` steps as they happen, then `final`
 * (or `error`). The client renders progress; the stored history is the
 * record.
 */
export function chatRoutes(chat: ChatService, signedIn: RequestHandler, logger: Logger): Router {
  const router = Router();
  router.use(signedIn);

  router.get('/orders', async (req, res) => {
    const rows = await chat.orders(req.customer!.id);
    res.json({
      orders: rows.map((o) => ({
        id: o.id,
        items: o.items,
        category: o.category,
        amount_inr: o.amount_inr,
        status: o.status,
        final_sale: o.final_sale,
        ordered_on: day(o.ordered_at),
        delivered_on: day(o.delivered_at),
        refund: o.refund_status
          ? { status: o.refund_status, amount_inr: o.refund_amount_inr }
          : null,
      })),
    });
  });

  router.get('/conversations', async (req, res) => {
    res.json({ conversations: await chat.listConversations(req.customer!.id) });
  });

  router.post('/conversations', requireJson, async (req, res) => {
    res.status(201).json(await chat.createConversation(req.customer!.id));
  });

  router.get('/conversations/:id', async (req, res) => {
    const id = idOf(req.params.id);
    const { messages, actions } = await chat.transcript(req.customer!.id, id);
    res.json({
      id,
      messages: messages.map((m) => ({
        turn: m.turn,
        role: m.role,
        content: m.content ?? '',
        ...(m.meta && {
          status: m.meta.status,
          overridden: m.meta.overridden,
          trace_id: m.meta.traceId,
        }),
        at: m.created_at,
      })),
      steps: actions.map((a) => ({ turn: a.turn, tool: a.tool, decision: a.decision, ok: a.ok })),
    });
  });

  router.post('/conversations/:id/messages', requireJson, async (req, res) => {
    const id = idOf(req.params.id);
    const { content } = parseRequest(messageBody, req.body);
    // Errors up to here (bad body, not found, busy) are plain JSON responses.
    const handle = await chat.beginTurn(req.customer!, id);

    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // nginx: do not buffer the stream
    });
    res.flushHeaders();
    // A comment line now and then keeps idle proxies from closing the stream.
    const keepAlive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(': keep-alive\n\n');
    }, 15_000);
    try {
      const result = await chat.completeTurn(handle, content, (event: AgentEvent) =>
        send(res, event.type, event),
      );
      send(res, 'final', {
        type: 'final',
        turn: handle.turn,
        status: result.answer.status,
        message: result.answer.message,
        overridden: result.answer.overridden,
        trace_id: result.traceId,
      });
    } catch (error) {
      logger.error({ err: error, conversationId: id, turn: handle.turn }, 'turn failed');
      send(res, 'error', {
        type: 'error',
        message: 'Something went wrong on our side. Please try again.',
      });
    } finally {
      clearInterval(keepAlive);
      res.end();
    }
  });

  return router;
}
