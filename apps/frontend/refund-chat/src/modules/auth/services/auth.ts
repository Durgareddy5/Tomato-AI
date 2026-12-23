import { api, ApiError } from '@/api/client';

export interface Customer {
  name: string;
  email: string;
}

export const login = (email: string, password: string) =>
  api<{ customer: Customer }>('/auth/login', { body: { email, password } });

export const logout = () => api<void>('/auth/logout', { body: {} });

/** The signed-in customer, or null when not signed in. */
export async function me(): Promise<Customer | null> {
  try {
    return (await api<{ customer: Customer }>('/auth/me')).customer;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return null;
    throw error;
  }
}
