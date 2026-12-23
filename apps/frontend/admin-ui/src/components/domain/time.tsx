import { useEffect, useState } from 'react';
import { formatDateTime, formatRelative } from '@/utils/format';

/** "3 minutes ago", with the exact time on hover; refreshes itself each 30 s. */
export function RelativeTime({ iso, className }: { iso: string | null; className?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  if (!iso) return <span className={className}>never</span>;
  return (
    <time dateTime={iso} title={formatDateTime(iso)} className={className}>
      {formatRelative(iso, now)}
    </time>
  );
}
