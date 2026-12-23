import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { cn } from '@/utils/cn';
import { Tooltip } from './tooltip';

/** Copies a value; the icon confirms for a moment. Errors (no clipboard permission) are shown. */
export function CopyButton({
  value,
  label = 'Copy',
  className,
}: {
  value: string;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <Tooltip content={copied ? 'Copied' : label}>
      <button
        type="button"
        aria-label={label}
        onClick={(e) => {
          e.stopPropagation();
          navigator.clipboard.writeText(value).then(
            () => setCopied(true),
            () => toast.error('Couldn’t copy. Your browser blocked clipboard access.'),
          );
        }}
        className={cn(
          'inline-flex size-6 shrink-0 items-center justify-center rounded-md text-subtle transition-colors hover:bg-surface-hover hover:text-foreground',
          className,
        )}
      >
        {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
      </button>
    </Tooltip>
  );
}

/** A monospace id with a copy button. */
export function IdText({
  value,
  display,
  className,
}: {
  value: string;
  display?: string;
  className?: string;
}) {
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-1', className)}>
      <code className="truncate font-mono text-[12px] text-foreground" title={value}>
        {display ?? value}
      </code>
      <CopyButton value={value} label="Copy id" />
    </span>
  );
}
