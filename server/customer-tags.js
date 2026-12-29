import { z } from 'zod';

export const customerTagsSchema = z
  .array(
    z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9][a-z0-9._-]{0,49}$/),
  )
  .max(50)
  .transform((tags) => [...new Set(tags)].sort());

export const matchesCustomerTags = (tenant, tags) =>
  !tags?.length || tags.some((tag) => tenant?.tags?.includes(tag));
