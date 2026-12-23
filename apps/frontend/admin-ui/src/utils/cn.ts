import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/** Tailwind class names, conditional and conflict-free (the shadcn/ui helper). */
export const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs));
