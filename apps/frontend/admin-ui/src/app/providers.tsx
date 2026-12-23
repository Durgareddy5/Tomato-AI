import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode, useEffect, useState } from 'react';
import { Toaster } from 'sonner';
import { ApiError, setUnauthorizedHandler } from '@/api/client';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ME_KEY } from '@/modules/auth/useMe';
import { ThemeProvider, useTheme } from './theme';

function ThemedToaster() {
  const { resolved } = useTheme();
  return (
    <Toaster
      theme={resolved}
      position="bottom-right"
      closeButton
      toastOptions={{ className: 'text-[13px]' }}
    />
  );
}

export function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            // A 4xx will not get better by retrying.
            retry: (count, error) =>
              !(error instanceof ApiError && error.status > 0 && error.status < 500) && count < 2,
            refetchOnWindowFocus: false,
          },
        },
      }),
  );

  // Any 401 means the session ended (expired, or signed out in another tab):
  // drop every cached answer and show the sign-in page.
  useEffect(() => {
    setUnauthorizedHandler(() => {
      // Only when someone was signed in: clearing the cache while the first
      // session check is still loading would leave that check pending forever.
      if (!client.getQueryData(ME_KEY)) return;
      client.clear();
      client.setQueryData(ME_KEY, null);
    });
  }, [client]);

  return (
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <TooltipProvider delayDuration={300} skipDelayDuration={150}>
          {children}
          <ThemedToaster />
        </TooltipProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
