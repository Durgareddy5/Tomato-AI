import { KeyRound, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Callout } from '@/components/ui/feedback';

/**
 * Shows a new API key exactly once. Only its hash is stored, so after this
 * dialog closes nobody, the console included, can show it again. It is held
 * in component state only: never logged, cached or put in the URL.
 */
export function KeyRevealDialog({
  apiKey,
  title = 'API key created',
  onClose,
}: {
  apiKey: string | null;
  title?: string;
  onClose: () => void;
}) {
  const [acknowledged, setAcknowledged] = useState(false);
  const close = () => {
    setAcknowledged(false);
    onClose();
  };
  // The gateway answers /v1 on the console's own host (Caddy; the Vite proxy in dev).
  const base = window.location.origin;
  const curl = apiKey
    ? `curl ${base}/v1/chat/completions \\
  -H "Authorization: Bearer ${apiKey}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello"}]}'`
    : '';

  return (
    <Dialog open={apiKey !== null} onOpenChange={(open) => !open && acknowledged && close()}>
      <DialogContent
        title={title}
        description="Copy it now and store it in your secret manager."
        footer={
          <Button variant="primary" onClick={close} disabled={!acknowledged}>
            Done
          </Button>
        }
      >
        <div className="flex flex-col gap-4">
          <Callout tone="warning" icon={<TriangleAlert />}>
            This is the only time the key is shown. If it is lost, revoke it and issue a new one.
          </Callout>
          <div>
            <p className="mb-1.5 text-xs font-medium text-muted">Secret key</p>
            <div className="flex items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2.5">
              <KeyRound className="size-4 shrink-0 text-subtle" aria-hidden />
              <code className="min-w-0 flex-1 font-mono text-[13px] break-all select-all">
                {apiKey}
              </code>
              {apiKey && <CopyButton value={apiKey} label="Copy key" />}
            </div>
          </div>
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <p className="text-xs font-medium text-muted">Try it</p>
              {apiKey && <CopyButton value={curl} label="Copy command" />}
            </div>
            <pre className="scrollbar-thin overflow-x-auto rounded-lg bg-zinc-950 p-3 font-mono text-[11.5px] leading-relaxed text-zinc-200">
              {curl}
            </pre>
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-[13px]">
            <input
              type="checkbox"
              className="size-4 accent-[var(--primary)]"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
            />
            I have stored this key somewhere safe
          </label>
        </div>
      </DialogContent>
    </Dialog>
  );
}
