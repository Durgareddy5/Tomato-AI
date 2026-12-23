import { Info, ShieldCheck } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Spinner } from '@/components/ui/spinner';
import { FINAL_STATUS } from '@/constants/statuses';
import type { LiveTurn } from '../hooks/useChat';
import type { Step, TranscriptMessage } from '../services/chat';
import { StepList } from './StepList';

function UserBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <p className="max-w-[80%] rounded-2xl rounded-br-md bg-brand-500 px-4 py-2.5 text-sm whitespace-pre-wrap text-white">
        {text}
      </p>
    </div>
  );
}

function AssistantBubble({ message, steps }: { message: TranscriptMessage; steps: Step[] }) {
  const status = message.status ? FINAL_STATUS[message.status] : undefined;
  return (
    <div className="flex justify-start">
      <div className="max-w-[85%] rounded-2xl rounded-bl-md border border-zinc-200 bg-white px-4 py-3 shadow-sm">
        <StepList
          steps={steps.map((s, i) => ({
            key: `${s.turn}-${i}`,
            name: s.tool,
            ok: s.ok,
            decision: s.decision,
          }))}
        />
        <p className="mt-2 text-sm whitespace-pre-wrap first:mt-0">{message.content}</p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {status && <Badge tone={status.tone}>{status.label}</Badge>}
          {message.overridden ? (
            <span
              className="inline-flex items-center gap-1 text-xs text-amber-700"
              title="The assistant's own answer did not match the records, so the system wrote this one."
            >
              <Info className="h-3.5 w-3.5" /> Corrected from the records
            </span>
          ) : (
            message.status && (
              <span
                className="inline-flex items-center gap-1 text-xs text-zinc-500"
                title="The status was checked against what the tools actually did."
              >
                <ShieldCheck className="h-3.5 w-3.5" /> Checked against the records
              </span>
            )
          )}
          {message.trace_id && (
            <span
              className="font-mono text-[10px] text-zinc-400"
              title="Trace id: this answer in the platform's traces"
            >
              trace {message.trace_id.slice(0, 12)}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

export function MessageList({
  messages,
  steps,
  live,
}: {
  messages: TranscriptMessage[];
  steps: Step[];
  live: LiveTurn | null;
}) {
  return (
    <div className="space-y-4">
      {messages.map((m, i) =>
        m.role === 'user' ? (
          <UserBubble key={i} text={m.content} />
        ) : (
          <AssistantBubble key={i} message={m} steps={steps.filter((s) => s.turn === m.turn)} />
        ),
      )}
      {live && (
        <>
          <UserBubble text={live.text} />
          <div className="flex justify-start">
            <div className="max-w-[85%] rounded-2xl rounded-bl-md border border-zinc-200 bg-white px-4 py-3 shadow-sm">
              <StepList steps={live.steps} />
              {live.thinking && (
                <p className="mt-2 flex items-center gap-2 text-sm text-zinc-500 first:mt-0">
                  <Spinner className="h-3.5 w-3.5" /> Working on it…
                </p>
              )}
              {live.error && (
                <p role="alert" className="mt-2 text-sm text-red-600 first:mt-0">
                  {live.error}
                </p>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
