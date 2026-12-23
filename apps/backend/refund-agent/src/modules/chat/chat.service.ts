import { AppError, Errors } from '@tomato/core';
import { withTransaction, type PgPool } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import type { Agent, AgentEvent, TurnResult } from '../agent/agent';
import { conversationRepository, type StoredMessage } from '../store/conversation.repository';
import { refundRepository, type CustomerRow } from '../store/refund.repository';

/** Messages of history the model sees (the newest; older turns fall off). */
export const HISTORY_LIMIT = 60;
/** Turns per conversation; then the customer starts a new one. */
export const MAX_TURNS = 30;
export const MAX_USER_MESSAGE = 2_000;

export interface ChatServiceDeps {
  db: PgPool;
  agent: Agent;
  logger: Logger;
  turnTimeoutMs: number;
  newId: () => string;
  now?: () => Date;
}

/** A claimed turn: the conversation is this request's until the turn ends. */
export interface TurnHandle {
  conversationId: string;
  customer: CustomerRow;
  turn: number;
  history: StoredMessage[];
}

const conflict = (message: string, code: string) =>
  new AppError(message, { status: 409, type: 'invalid_request_error', code });

export class ChatService {
  private readonly now: () => Date;

  constructor(private readonly d: ChatServiceDeps) {
    this.now = d.now ?? (() => new Date());
  }

  async createConversation(customerId: string): Promise<{ id: string }> {
    const id = this.d.newId();
    await conversationRepository.create(this.d.db, id, customerId);
    return { id };
  }

  async listConversations(customerId: string) {
    return conversationRepository.listOf(this.d.db, customerId, 20);
  }

  async transcript(customerId: string, id: string) {
    if (!(await conversationRepository.exists(this.d.db, id, customerId))) {
      throw Errors.notFound('Conversation not found.', 'conversation_not_found');
    }
    return conversationRepository.transcript(this.d.db, id);
  }

  async orders(customerId: string) {
    return refundRepository.ordersOf(this.d.db, customerId);
  }

  /**
   * Claims the conversation for one turn (404 / 409 before any streaming
   * starts, so the client gets a plain error) and loads its history.
   */
  async beginTurn(customer: CustomerRow, conversationId: string): Promise<TurnHandle> {
    const now = this.now();
    const busyUntil = new Date(now.getTime() + this.d.turnTimeoutMs + 30_000);
    const claim = await conversationRepository.claimTurn(
      this.d.db,
      conversationId,
      customer.id,
      busyUntil,
      now,
      MAX_TURNS,
    );
    if (!claim.ok) {
      if (claim.reason === 'not_found') {
        throw Errors.notFound('Conversation not found.', 'conversation_not_found');
      }
      throw claim.reason === 'busy'
        ? conflict(
            'This conversation is still answering the previous message.',
            'conversation_busy',
          )
        : conflict('This conversation is full: start a new one.', 'conversation_full');
    }
    try {
      const history = await conversationRepository.history(
        this.d.db,
        conversationId,
        HISTORY_LIMIT,
      );
      return { conversationId, customer, turn: claim.turn, history };
    } catch (error) {
      await conversationRepository.release(this.d.db, conversationId).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Runs the turn and stores its messages (all together, so the stored
   * history is always a valid sequence), then frees the conversation,
   * whatever happened. The turn has a deadline of its own; a client that
   * goes away does not stop it: what the tools did is then recorded in the
   * history the customer sees when they come back.
   */
  async completeTurn(
    handle: TurnHandle,
    userText: string,
    emit?: (event: AgentEvent) => void,
  ): Promise<TurnResult> {
    try {
      const result = await this.d.agent.runTurn({
        conversationId: handle.conversationId,
        customerId: handle.customer.id,
        customerName: handle.customer.name,
        turn: handle.turn,
        history: handle.history,
        userText,
        signal: AbortSignal.timeout(this.d.turnTimeoutMs),
        ...(emit && { emit }),
      });
      await withTransaction(this.d.db, (db) =>
        conversationRepository.append(db, handle.conversationId, result.messages),
      );
      this.d.logger.info(
        {
          conversationId: handle.conversationId,
          turn: handle.turn,
          status: result.answer.status,
          overridden: result.answer.overridden,
          steps: result.steps,
          toolCalls: result.toolCalls,
          stopReason: result.stopReason,
          traceId: result.traceId,
        },
        'turn completed',
      );
      return result;
    } finally {
      await conversationRepository
        .release(this.d.db, handle.conversationId)
        .catch((error: unknown) =>
          this.d.logger.error(
            { err: error, conversationId: handle.conversationId },
            'release failed',
          ),
        );
    }
  }
}
