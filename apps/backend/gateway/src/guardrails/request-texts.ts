import type { ChatMessage, ChatRequest, TextContentPart } from '@tomato/providers';

/**
 * Every piece of free text in a request that goes upstream and can carry
 * PII (§8.1): message contents (a string or text parts, any role) and the
 * arguments of earlier tool calls. Tool definitions, schemas and names are
 * written by the team's developers, not by its users, and are left alone.
 */
export function requestTexts(req: ChatRequest): string[] {
  const texts: string[] = [];
  for (const message of req.messages) {
    collectContent(message.content, texts);
    if (message.role === 'assistant') {
      for (const call of message.tool_calls ?? []) texts.push(call.function.arguments);
    }
  }
  return texts;
}

/**
 * A copy of the request with every text from `requestTexts` passed through
 * `map`, in the same order. The client's object is never changed.
 */
export function mapRequestTexts(req: ChatRequest, map: (text: string) => string): ChatRequest {
  return { ...req, messages: req.messages.map((m) => mapMessage(m, map)) };
}

function collectContent(content: ChatMessage['content'], into: string[]): void {
  if (typeof content === 'string') into.push(content);
  else if (Array.isArray(content)) for (const part of content) into.push(part.text);
}

function mapContent<C extends ChatMessage['content']>(content: C, map: (t: string) => string): C {
  if (typeof content === 'string') return map(content) as C;
  if (Array.isArray(content)) {
    return content.map((part: TextContentPart) => ({ ...part, text: map(part.text) })) as C;
  }
  return content;
}

function mapMessage(message: ChatMessage, map: (t: string) => string): ChatMessage {
  if (message.role !== 'assistant') {
    return { ...message, content: mapContent(message.content, map) } as ChatMessage;
  }
  return {
    ...message,
    ...(message.content !== undefined && { content: mapContent(message.content, map) }),
    ...(message.tool_calls && {
      tool_calls: message.tool_calls.map((call) => ({
        ...call,
        function: { ...call.function, arguments: map(call.function.arguments) },
      })),
    }),
  };
}
