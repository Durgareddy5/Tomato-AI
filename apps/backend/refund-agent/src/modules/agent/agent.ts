import { newSpanId, newToolCallId, newTraceId } from '@tomato/core';
import type { PgPool } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import type { EligibilityTokens } from '../policy/eligibility-token';
import type { NewMessage, StoredMessage } from '../store/conversation.repository';
import {
  refundRepository,
  type ActionDecision,
  type AgentActionInput,
} from '../store/refund.repository';
import { TOOLS } from '../tools/registry';
import type { Tool, ToolContext, ToolEffect, ToolOutcome } from '../tools/tool-types';
import { groundAnswer, type GroundedAnswer } from './grounding';
import {
  LlmError,
  parseFinalClaim,
  type ChatMessage,
  type LlmClient,
  type ToolCall,
} from './llm-client';
import type { SpanSink } from './span-publisher';

/**
 * The agent loop (§12.1). The LLM decides which tool to call next; the
 * application decides whether anything happens (the tools enforce the
 * rules). It always ends:
 *
 *   - at most `maxSteps` model calls with tools,
 *   - at most `maxToolCalls` tool calls (more are answered "limit", not run),
 *   - at most `maxConsecutiveFailures` failed tool calls in a row,
 *
 * and then ONE final call, with no tools and the final_answer JSON schema,
 * whose status is grounded against the tool results before the customer
 * sees it (§12.4).
 */
export const AGENT_LIMITS = { maxSteps: 6, maxToolCalls: 10, maxConsecutiveFailures: 3 } as const;
export type AgentLimits = {
  maxSteps: number;
  maxToolCalls: number;
  maxConsecutiveFailures: number;
};

export type StopReason =
  | 'answered' // the model stopped calling tools
  | 'step_limit'
  | 'tool_limit'
  | 'tool_failures'
  | 'model_error'; // a gateway call failed (the final answer is the system's)

/** Progress for the chat UI, as it happens. Never secrets: no tokens, no arguments. */
export type AgentEvent =
  | { type: 'turn'; turn: number; traceId: string }
  | { type: 'thinking'; step: number }
  | {
      type: 'tool';
      step: number;
      name: string;
      decision: ActionDecision;
      ok: boolean;
      detail: string;
    };

export interface TurnInput {
  conversationId: string;
  customerId: string;
  customerName: string;
  turn: number;
  /** The stored conversation so far (user, assistant and tool messages). */
  history: readonly StoredMessage[];
  userText: string;
  emit?: (event: AgentEvent) => void;
  signal?: AbortSignal;
}

export interface TurnResult {
  /** The turn's messages to store: the user's, the tool round trips, the final answer. */
  messages: NewMessage[];
  answer: GroundedAnswer;
  traceId: string;
  stopReason: StopReason;
  steps: number;
  toolCalls: number;
}

export interface AgentDeps {
  llm: LlmClient;
  db: PgPool;
  tokens: EligibilityTokens;
  spans: SpanSink;
  logger: Logger;
  newId: () => string;
  /** Writes one audit row (default: refund.agent_actions). */
  audit?: (action: AgentActionInput) => Promise<void>;
  /** The tool registry (default: TOOLS). Tests pass their own. */
  tools?: ReadonlyMap<string, Tool<unknown>>;
  now?: () => Date;
  limits?: AgentLimits;
}

const FAILED: ReadonlySet<ActionDecision> = new Set(['invalid', 'unknown_tool', 'error', 'limit']);
const TOOL_CALL_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

export class Agent {
  private readonly limits: AgentLimits;
  private readonly now: () => Date;
  private readonly tools: ReadonlyMap<string, Tool<unknown>>;
  private readonly audit: (action: AgentActionInput) => Promise<void>;

  constructor(private readonly deps: AgentDeps) {
    this.limits = deps.limits ?? AGENT_LIMITS;
    this.now = deps.now ?? (() => new Date());
    this.tools = deps.tools ?? TOOLS;
    this.audit = deps.audit ?? ((action) => refundRepository.insertAction(deps.db, action));
  }

  async runTurn(input: TurnInput): Promise<TurnResult> {
    const started = performance.now();
    const startedAtMs = Date.now();
    const traceId = newTraceId();
    const turnSpanId = newSpanId();
    const traceparent = `00-${traceId}-${turnSpanId}-01`;
    const emit = input.emit ?? (() => undefined);
    emit({ type: 'turn', turn: input.turn, traceId });

    const ctx: ToolContext = {
      db: this.deps.db,
      customerId: input.customerId, // from the session: never from the model
      now: this.now,
      tokens: this.deps.tokens,
      newId: this.deps.newId,
    };
    const variables = {
      customer_name: input.customerName,
      today: this.now().toISOString().slice(0, 10),
    };
    const call = (messages: readonly ChatMessage[], final: boolean) =>
      this.deps.llm.complete({
        messages,
        final,
        variables,
        sessionId: input.conversationId,
        traceparent,
        signal: input.signal,
      });

    const user: ChatMessage = { role: 'user', content: input.userText };
    const turnMessages: ChatMessage[] = [user];
    const context = () => [...(input.history as ChatMessage[]), ...turnMessages];
    const effects: ToolEffect[] = [];
    const seen = new Map<string, ToolOutcome['result']>();
    let steps = 0;
    let toolCalls = 0;
    let failures = 0;
    let stopReason: StopReason = 'step_limit';
    let modelFailed = false;
    let lastRequestId: string | null = null;

    while (steps < this.limits.maxSteps) {
      steps += 1;
      emit({ type: 'thinking', step: steps });
      let reply;
      try {
        reply = await call(context(), false);
      } catch (error) {
        this.logModelError(error, input, steps);
        stopReason = 'model_error';
        modelFailed = true;
        break;
      }
      lastRequestId = reply.requestId;
      if (reply.toolCalls.length === 0) {
        // The model is done. Its draft reply is not kept: the final call
        // below writes the answer, in the checked JSON format.
        stopReason = 'answered';
        break;
      }

      // Every tool call needs an id its tool message can answer; a
      // provider that sent none (or a strange one) gets ours.
      const toolCallsOfReply: ToolCall[] = reply.toolCalls.map((c) => ({
        ...c,
        id: TOOL_CALL_ID.test(c.id) ? c.id : newToolCallId(),
      }));
      turnMessages.push({
        role: 'assistant',
        content: reply.content && reply.content.trim() !== '' ? reply.content : null,
        tool_calls: toolCallsOfReply,
      });

      for (const tc of toolCallsOfReply) {
        const done = await this.executeCall(tc, ctx, input, {
          step: steps,
          traceId,
          turnSpanId,
          requestId: reply.requestId,
          seen,
          overLimit: toolCalls >= this.limits.maxToolCalls,
        });
        if (done.decision !== 'limit' && done.decision !== 'duplicate') toolCalls += 1;
        effects.push(...done.effects);
        failures = FAILED.has(done.decision) ? failures + 1 : 0;
        // Every tool call is answered, even one not run: a tool_call without
        // its tool message is an invalid conversation for every provider.
        turnMessages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify(done.result),
        });
        emit({
          type: 'tool',
          step: steps,
          name: this.tools.has(tc.function.name) ? tc.function.name : 'unknown',
          decision: done.decision,
          ok: done.result.ok,
          detail: detailOf(done.result),
        });
      }
      if (failures >= this.limits.maxConsecutiveFailures) {
        stopReason = 'tool_failures';
        break;
      }
      if (toolCalls >= this.limits.maxToolCalls) {
        stopReason = 'tool_limit';
        break;
      }
    }

    // The final answer: one call, no tools, the final_answer schema
    // (checked, and repaired once, by the gateway). Skipped when the
    // gateway just failed: the system answers from the tool results.
    let claim;
    if (!modelFailed) {
      try {
        const final = await call(context(), true);
        lastRequestId = final.requestId;
        claim = parseFinalClaim(final.content);
        if (!claim) this.deps.logger.warn({ requestId: final.requestId }, 'final answer unusable');
      } catch (error) {
        this.logModelError(error, input, steps + 1);
        modelFailed = true;
      }
    }
    const answer = groundAnswer(claim, effects, { modelFailed });
    if (answer.overridden && claim) {
      this.deps.logger.warn(
        {
          conversationId: input.conversationId,
          turn: input.turn,
          claimed: answer.claimedStatus,
          status: answer.status,
          reason: answer.overrideReason,
          traceId,
        },
        'final answer overridden by the tool results',
      );
    }

    const durationMs = performance.now() - started;
    this.deps.spans.publish({
      v: 1,
      traceId,
      spanId: turnSpanId,
      sessionId: input.conversationId,
      atMs: startedAtMs,
      name: 'agent.turn',
      kind: 'agent',
      status: modelFailed ? 'error' : 'ok',
      durationMs,
      attrs: {
        turn: input.turn,
        steps,
        'tool.calls': toolCalls,
        'stop.reason': stopReason,
        'final.status': answer.status,
        'final.claimed': answer.claimedStatus,
        'final.overridden': answer.overridden,
        'gateway.last_request_id': lastRequestId,
      },
    });

    const messages: NewMessage[] = turnMessages.map((m) => ({
      turn: input.turn,
      body: m as StoredMessage,
    }));
    messages.push({
      turn: input.turn,
      body: { role: 'assistant', content: answer.message },
      meta: {
        status: answer.status,
        claimedStatus: answer.claimedStatus,
        overridden: answer.overridden,
        overrideReason: answer.overrideReason,
        traceId,
        stopReason,
      },
    });
    return { messages, answer, traceId, stopReason, steps, toolCalls };
  }

  /** Runs (or refuses) one tool call, audits it, and sends its span. */
  private async executeCall(
    tc: ToolCall,
    ctx: ToolContext,
    input: TurnInput,
    at: {
      step: number;
      traceId: string;
      turnSpanId: string;
      requestId: string | null;
      seen: Map<string, ToolOutcome['result']>;
      overLimit: boolean;
    },
  ): Promise<{ decision: ActionDecision; result: ToolOutcome['result']; effects: ToolEffect[] }> {
    const started = performance.now();
    const startedAtMs = Date.now();
    const name = tc.function.name;
    const tool = this.tools.get(name);
    let args: unknown = null;
    let decision: ActionDecision;
    let outcome: ToolOutcome;

    const previous = at.seen.get(tc.id);
    if (previous) {
      decision = 'duplicate';
      outcome = { result: previous, effects: [] };
    } else if (at.overLimit) {
      decision = 'limit';
      outcome = fail(
        'tool_call_limit',
        'Too many tool calls in this turn: answer the customer now.',
      );
    } else if (!tool) {
      decision = 'unknown_tool';
      outcome = fail('unknown_tool', `There is no tool named "${name.slice(0, 64)}".`);
    } else {
      try {
        args = JSON.parse(tc.function.arguments || '{}');
      } catch {
        args = tc.function.arguments.slice(0, 1_000);
      }
      const parsed = tool.args.safeParse(args);
      if (typeof args === 'string' || !parsed.success) {
        decision = 'invalid';
        const issue = parsed.success ? undefined : parsed.error.issues[0];
        outcome = fail(
          'invalid_arguments',
          issue
            ? `${issue.path.join('.') || 'arguments'}: ${issue.message}`
            : 'The arguments are not a JSON object.',
        );
      } else {
        try {
          outcome = await tool.run(ctx, parsed.data);
          decision = 'executed';
        } catch (error) {
          this.deps.logger.error(
            { err: error, tool: name, conversationId: input.conversationId },
            'tool failed',
          );
          decision = 'error';
          outcome = fail('tool_failed', 'The tool failed. Do not retry it; tell the customer.');
        }
      }
    }
    if (decision !== 'duplicate') at.seen.set(tc.id, outcome.result);
    const durationMs = performance.now() - started;

    // The audit row: what was proposed, what the application decided, what came back.
    await this.audit({
      id: this.deps.newId(),
      conversationId: input.conversationId,
      turn: input.turn,
      customerId: input.customerId,
      tool: name.slice(0, 64) || '(empty)',
      toolCallId: tc.id,
      args: redactArgs(args),
      decision,
      result: redactResult(outcome.result),
      traceId: at.traceId,
      requestId: at.requestId,
      durationMs,
    });

    this.deps.spans.publish({
      v: 1,
      traceId: at.traceId,
      spanId: newSpanId(),
      parentSpanId: at.turnSpanId,
      sessionId: input.conversationId,
      atMs: startedAtMs,
      name: tool ? `tool.${name}` : 'tool.unknown',
      kind: 'tool',
      status: outcome.result.ok && !FAILED.has(decision) ? 'ok' : 'error',
      durationMs,
      attrs: {
        'tool.name': name.slice(0, 64),
        'tool.decision': decision,
        'tool.ok': outcome.result.ok,
        'tool.call_id': tc.id,
        step: at.step,
        'gateway.request_id': at.requestId,
        ...(typeof outcome.result.error === 'string' && { 'tool.error': outcome.result.error }),
        ...(typeof outcome.result.order_id === 'string' && { order_id: outcome.result.order_id }),
      },
    });
    return { decision, result: outcome.result, effects: outcome.effects };
  }

  private logModelError(error: unknown, input: TurnInput, step: number) {
    const e = error instanceof LlmError ? error : undefined;
    this.deps.logger.warn(
      {
        conversationId: input.conversationId,
        turn: input.turn,
        step,
        status: e?.status,
        code: e?.code,
        requestId: e?.requestId,
        err: e ? undefined : error,
      },
      'gateway call failed',
    );
  }
}

const fail = (error: string, message: string): ToolOutcome => ({
  result: { ok: false, error, message },
  effects: [],
});

/** The eligibility token is a bearer proof: the audit keeps that one was given, not the token. */
function redactArgs(args: unknown): unknown {
  if (args && typeof args === 'object' && 'eligibility_token' in args) {
    return { ...args, eligibility_token: '[redacted]' };
  }
  return args;
}
function redactResult(result: ToolOutcome['result']): ToolOutcome['result'] {
  return 'eligibility_token' in result ? { ...result, eligibility_token: '[issued]' } : result;
}

/** A short, safe line for the chat UI's step list. */
function detailOf(result: ToolOutcome['result']): string {
  if (!result.ok) return String(result.error ?? 'failed');
  if (typeof result.eligible === 'boolean') {
    return result.eligible
      ? `eligible: ${String(result.action)}`
      : `not eligible: ${String(result.action)}`;
  }
  if (typeof result.status === 'string' && 'refund_id' in result) return String(result.status);
  if ('ticket_id' in result) return 'ticket open';
  if ('template' in result) return result.sent ? `sent ${String(result.template)}` : 'already sent';
  if (typeof result.status === 'string') return `order ${String(result.status)}`;
  return 'done';
}
