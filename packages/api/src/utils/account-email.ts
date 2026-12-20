import { z } from 'zod';

/**
 * The e-mail address of an account. "Jane@Example.com" and "jane@example.com"
 * are the same address, so it is stored and looked up in small letters. The
 * mobile app always sends small letters.
 */
export const accountEmail = (message?: string) => z.string().email(message).toLowerCase();
