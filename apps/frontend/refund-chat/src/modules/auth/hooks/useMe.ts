import { useQuery } from '@tanstack/react-query';
import { me } from '../services/auth';

export const ME_KEY = ['me'] as const;

export const useMe = () => useQuery({ queryKey: ME_KEY, queryFn: me, staleTime: 60_000 });
