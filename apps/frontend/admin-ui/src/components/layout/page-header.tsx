import { ChevronRight } from 'lucide-react';
import { type ReactNode, useEffect } from 'react';
import { Link } from 'react-router';
import { WINDOWS, useScope } from '@/app/scope';
import { Segmented } from '@/components/ui/segmented';
import { cn } from '@/utils/cn';

/**
 * Title, breadcrumbs and actions of a page. Also sets the document title,
 * so tabs and history read "Traces · Tomato Console".
 */
export function PageHeader({
  title,
  description,
  actions,
  breadcrumbs,
  className,
  documentTitle,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  breadcrumbs?: Array<{ label: string; to?: string }>;
  className?: string;
  /** When the title is not plain text. */
  documentTitle?: string;
}) {
  const plain = documentTitle ?? (typeof title === 'string' ? title : null);
  useEffect(() => {
    if (plain) document.title = `${plain} · Tomato Console`;
  }, [plain]);
  const { search } = useScope();

  return (
    <div
      className={cn(
        'mb-6 flex flex-col gap-4 md:flex-row md:items-end md:justify-between',
        className,
      )}
    >
      <div className="min-w-0">
        {breadcrumbs && breadcrumbs.length > 0 && (
          <nav aria-label="Breadcrumb" className="mb-1.5">
            <ol className="flex flex-wrap items-center gap-1 text-[13px] text-muted">
              {breadcrumbs.map((b, i) => (
                <li key={i} className="flex items-center gap-1">
                  {i > 0 && <ChevronRight className="size-3.5 text-subtle" aria-hidden />}
                  {b.to ? (
                    <Link to={`${b.to}${search}`} className="hover:text-foreground hover:underline">
                      {b.label}
                    </Link>
                  ) : (
                    <span aria-current="page">{b.label}</span>
                  )}
                </li>
              ))}
            </ol>
          </nav>
        )}
        <h1 className="truncate text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
          {title}
        </h1>
        {description && <p className="mt-1 text-sm text-muted">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** The time-window switch for pages whose numbers cover a window. */
export function WindowPicker() {
  const scope = useScope();
  return (
    <Segmented
      aria-label="Time window"
      value={scope.window}
      onValueChange={scope.setWindow}
      options={WINDOWS.map((w) => ({ value: w.value, label: w.label, title: w.long }))}
    />
  );
}
