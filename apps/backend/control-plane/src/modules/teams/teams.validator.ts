import { z } from 'zod';

export const uuidParam = z.object({ id: z.uuid({ message: 'Not a valid id.' }) });

export const createTeamBody = z.object({
  name: z.string().trim().min(1).max(100),
});

export const updateTeamBody = z.object({
  status: z.enum(['active', 'suspended']),
});

export const createKeyBody = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    rpm: z.number().int().min(1).max(100_000).optional(),
  })
  .default({});

/** PATCH /api/keys/:id: rename a key or change its requests per minute. */
export const updateKeyBody = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    rpm: z.number().int().min(1).max(100_000).optional(),
  })
  .strict()
  .refine((b) => b.name !== undefined || b.rpm !== undefined, {
    message: 'give name, rpm or both',
    path: ['name'],
  });
