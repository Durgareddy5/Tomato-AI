import { Compass, RotateCw, TriangleAlert } from 'lucide-react';
import { type ComponentType, lazy, type ReactNode, Suspense } from 'react';
import {
  createBrowserRouter,
  isRouteErrorResponse,
  Link,
  Navigate,
  RouterProvider,
  useLocation,
  useRouteError,
} from 'react-router';
import { AppShell } from '@/components/layout/app-shell';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/feedback';
import { PageSpinner } from '@/components/ui/spinner';
import { LoginPage } from '@/modules/auth/LoginPage';
import { useMe } from '@/modules/auth/useMe';

/** Pages load on first visit: the sign-in page never downloads the charts. */
function page<K extends string>(
  load: () => Promise<Record<K, ComponentType>>,
  name: K,
): ComponentType {
  const Lazy = lazy(() =>
    load().then((m) => {
      const Component: ComponentType = m[name];
      return { default: Component };
    }),
  );
  return function Page() {
    return (
      <Suspense fallback={<PageSpinner />}>
        <Lazy />
      </Suspense>
    );
  };
}

const Overview = page(() => import('@/modules/overview/OverviewPage'), 'OverviewPage');
const Traces = page(() => import('@/modules/traces/TracesPage'), 'TracesPage');
const TraceDetail = page(() => import('@/modules/traces/TraceDetailPage'), 'TraceDetailPage');
const Conversations = page(
  () => import('@/modules/conversations/ConversationsPage'),
  'ConversationsPage',
);
const Conversation = page(
  () => import('@/modules/conversations/ConversationPage'),
  'ConversationPage',
);
const Providers = page(() => import('@/modules/providers/ProvidersPage'), 'ProvidersPage');
const Teams = page(() => import('@/modules/teams/TeamsPage'), 'TeamsPage');
const TeamDetail = page(() => import('@/modules/teams/TeamDetailPage'), 'TeamDetailPage');
const Prompts = page(() => import('@/modules/prompts/PromptsPage'), 'PromptsPage');
const PromptDetail = page(() => import('@/modules/prompts/PromptDetailPage'), 'PromptDetailPage');
const Evals = page(() => import('@/modules/evals/EvalsPage'), 'EvalsPage');
const EvalRun = page(() => import('@/modules/evals/EvalRunPage'), 'EvalRunPage');
const Audit = page(() => import('@/modules/audit/AuditPage'), 'AuditPage');
const Pipeline = page(() => import('@/modules/pipeline/PipelinePage'), 'PipelinePage');

/** Signed-in area: the session is checked once here; every page below can rely on it. */
function RequireSession({ children }: { children: ReactNode }) {
  const me = useMe();
  const location = useLocation();
  if (me.isPending) return <FullPageSpinner />;
  if (me.isError) return <BootError onRetry={() => me.refetch()} />;
  if (!me.data) {
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  }
  return <>{children}</>;
}

function LoginRoute() {
  const me = useMe();
  if (me.isPending) return <FullPageSpinner />;
  if (me.data) return <Navigate to="/" replace />;
  return <LoginPage />;
}

const FullPageSpinner = () => (
  <div className="flex min-h-dvh items-center justify-center">
    <PageSpinner />
  </div>
);

function BootError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex min-h-dvh items-center justify-center">
      <EmptyState
        icon={<TriangleAlert />}
        title="Can’t reach the control plane"
        description="The console could not check your session. The service may be restarting."
        action={
          <Button onClick={onRetry}>
            <RotateCw /> Try again
          </Button>
        }
      />
    </div>
  );
}

function NotFound() {
  return (
    <EmptyState
      className="py-24"
      icon={<Compass />}
      title="This page doesn’t exist"
      description="The link may be old, or the item was removed."
      action={
        <Button asChild variant="primary">
          <Link to="/">Back to overview</Link>
        </Button>
      }
    />
  );
}

/** A render error in a page: the shell stays, the page offers a reload. */
function RouteError() {
  const error = useRouteError();
  const detail = isRouteErrorResponse(error)
    ? `${error.status} ${error.statusText}`
    : error instanceof Error
      ? error.message
      : 'Unknown error';
  return (
    <EmptyState
      className="py-24"
      icon={<TriangleAlert />}
      title="Something broke on this page"
      description={detail}
      action={
        <Button onClick={() => window.location.reload()}>
          <RotateCw /> Reload
        </Button>
      }
    />
  );
}

const basename = import.meta.env.BASE_URL.replace(/\/$/, '') || '/';

const router = createBrowserRouter(
  [
    { path: '/login', element: <LoginRoute /> },
    {
      element: (
        <RequireSession>
          <AppShell />
        </RequireSession>
      ),
      children: [
        {
          errorElement: <RouteError />,
          children: [
            { index: true, element: <Overview /> },
            { path: 'traces', element: <Traces /> },
            { path: 'traces/:requestId', element: <TraceDetail /> },
            { path: 'conversations', element: <Conversations /> },
            { path: 'conversations/:teamId/:sessionId', element: <Conversation /> },
            { path: 'providers', element: <Providers /> },
            { path: 'teams', element: <Teams /> },
            { path: 'teams/:teamId', element: <TeamDetail /> },
            { path: 'teams/:teamId/:tab', element: <TeamDetail /> },
            { path: 'prompts', element: <Prompts /> },
            { path: 'prompts/:name', element: <PromptDetail /> },
            { path: 'evals', element: <Evals /> },
            { path: 'evals/runs/:runId', element: <EvalRun /> },
            { path: 'audit', element: <Audit /> },
            { path: 'pipeline', element: <Pipeline /> },
            { path: '*', element: <NotFound /> },
          ],
        },
      ],
    },
  ],
  { basename },
);

export const AppRouter = () => <RouterProvider router={router} />;
