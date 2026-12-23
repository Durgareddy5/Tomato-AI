import { SendHorizontal } from 'lucide-react';
import { type FormEvent, type KeyboardEvent, useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';

const MAX = 2_000;

/** Enter sends, Shift+Enter adds a line. */
export function Composer({
  value,
  onChange,
  onSend,
  disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  onSend: () => void;
  disabled: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!disabled) ref.current?.focus();
  }, [disabled]);

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (!disabled && value.trim()) onSend();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <form
      onSubmit={submit}
      className="flex items-end gap-2 rounded-2xl border border-zinc-200 bg-white p-2 shadow-sm focus-within:border-brand-500/60"
    >
      <textarea
        ref={ref}
        rows={1}
        maxLength={MAX}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Ask about an order, e.g. “refund TMT-20001”"
        aria-label="Message"
        className="max-h-40 min-h-10 flex-1 resize-none bg-transparent px-2 py-2 text-sm focus:outline-none"
      />
      <Button type="submit" size="icon" disabled={disabled || !value.trim()} aria-label="Send">
        <SendHorizontal className="h-4 w-4" />
      </Button>
    </form>
  );
}
