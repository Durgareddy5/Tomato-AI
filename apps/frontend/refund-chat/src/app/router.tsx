import type { ReactNode } from 'react';
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router';
import { Spinner } from '@/components/ui/spinner';
import { useMe } from '@/modules/auth/hooks/useMe';
import { LoginPage } from '@/modules/auth/pages/LoginPage';
import { ChatPage } from '@/modules/chat/pages/ChatPage';

/** Signed in: the chat; signed out: the login page. */
function Signed({
  children,
}: {
  children: (c: NonNullable<ReturnType<typeof useMe>['data']>) => ReactNode;
}) {
  const me = useMe();
  if (me.isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-zinc-400">
        <Spinner />
      </div>
    );
  }
  if (!me.data) return <Navigate to="/login" replace />;
  return <>{children(me.data)}</>;
}

function Chat() {
  return <Signed>{(customer) => <ChatPage customer={customer} />}</Signed>;
}

function Login() {
  const me = useMe();
  if (me.data) return <Navigate to="/" replace />;
  return <LoginPage />;
}

const router = createBrowserRouter([
  { path: '/login', element: <Login /> },
  { path: '/', element: <Chat /> },
  { path: '/c/:conversationId', element: <Chat /> },
  { path: '*', element: <Navigate to="/" replace /> },
]);

export const AppRouter = () => <RouterProvider router={router} />;
