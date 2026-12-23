import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { useNavigate } from 'react-router';
import { Brand } from '@/components/layout/AppHeader';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { ME_KEY } from '../hooks/useMe';
import { login } from '../services/auth';

const DEMO_ACCOUNTS = [
  { email: 'asha@demo.tomato', who: 'Asha: six orders, one per scenario' },
  { email: 'ravi@demo.tomato', who: 'Ravi: three refunds in the last 90 days' },
];

export function LoginPage() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: () => login(email, password),
    onSuccess: ({ customer }) => {
      queryClient.setQueryData(ME_KEY, customer);
      void navigate('/', { replace: true });
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    mutation.mutate();
  };

  return (
    <main className="flex min-h-full items-center justify-center p-6">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex justify-center">
          <Brand />
        </div>
        <form
          onSubmit={submit}
          className="space-y-4 rounded-2xl border border-zinc-200 bg-white p-6 shadow-sm"
        >
          <div>
            <h1 className="text-lg font-semibold">Sign in</h1>
            <p className="text-sm text-zinc-500">Get help with refunds and cancellations.</p>
          </div>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">Email</span>
            <Input
              type="email"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">Password</span>
            <Input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </label>
          {mutation.error && (
            <p role="alert" className="text-sm text-red-600">
              {mutation.error.message}
            </p>
          )}
          <Button type="submit" className="w-full" disabled={mutation.isPending}>
            {mutation.isPending && <Spinner />} Sign in
          </Button>
        </form>
        <div className="mt-6 rounded-xl border border-dashed border-zinc-300 p-4 text-sm text-zinc-600">
          <p className="mb-2 font-medium text-zinc-800">Demo accounts (password in the README)</p>
          <ul className="space-y-1.5">
            {DEMO_ACCOUNTS.map((a) => (
              <li key={a.email}>
                <button
                  type="button"
                  className="font-mono text-brand-600 hover:underline"
                  onClick={() => setEmail(a.email)}
                >
                  {a.email}
                </button>
                <span className="block text-xs text-zinc-500">{a.who}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </main>
  );
}
