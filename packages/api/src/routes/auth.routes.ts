import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import * as authService from '../services/auth.service';
import { authenticate, authenticateWith } from '../middleware/authenticate';
import { accountEmail } from '../utils/account-email';
import { AppError } from '../utils/errors';
import { env } from '../utils/env';
import { BY_ADDRESS } from '../utils/rate-limit';

const registerSchema = z.object({
  email: accountEmail('Invalid email address'),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
    .regex(/[0-9]/, 'Password must contain at least one number'),
  firstName: z.string().min(1).max(100),
  lastName: z.string().min(1).max(100),
  companyName: z.string().min(2).max(255),
  country: z.string().optional(),
  currency: z.string().length(3).optional(),
});

const loginSchema = z.object({
  email: accountEmail(),
  password: z.string().min(1),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(1),
});

const logoutSchema = z.object({
  refreshToken: z.string().min(1),
});

const updateDefaultsSchema = z.object({
  defaultProjectId: z.string().uuid().nullable(),
  defaultSiteId: z.string().uuid().nullable(),
});

const forgotPasswordSchema = z.object({
  email: accountEmail(),
});

const resetPasswordSchema = z.object({
  token: z.string().min(1),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
    .regex(/[0-9]/, 'Password must contain at least one number'),
});

export async function authRoutes(fastify: FastifyInstance): Promise<void> {
  // POST /api/v1/auth/register
  // Self-service signup creates a brand-new company. Gated server-side by
  // ALLOW_PUBLIC_REGISTRATION (default: on outside production, off in
  // production). Checked first so a disabled endpoint reveals nothing about
  // validation rules or existing accounts. env is read per request so the
  // flag is a single source of truth that tests can toggle.
  // Sign-in, refresh, registration and password reset are always rate limited
  // per client address (BY_ADDRESS), whatever token the request carries.
  fastify.post('/register', { config: BY_ADDRESS }, async (request, reply) => {
    if (!env.ALLOW_PUBLIC_REGISTRATION) {
      return reply.status(403).send({
        error: 'Public registration is disabled. Ask your company administrator for an account.',
        code:  'REGISTRATION_DISABLED',
      });
    }

    const parsed = registerSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(422).send({
        error: 'Validation failed',
        code: 'VALIDATION_ERROR',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    try {
      const result = await authService.register(fastify, parsed.data);
      // Send refresh token as httpOnly cookie
      reply.setCookie('refreshToken', result.tokens.refreshToken, {
        httpOnly: true,
        secure: process.env['NODE_ENV'] === 'production',
        sameSite: 'strict',
        path: '/',
        maxAge: 60 * 60 * 24 * 7, // 7 days
      });
      return reply.status(201).send({
        user:         result.user,
        accessToken:  result.tokens.accessToken,
        refreshToken: result.tokens.refreshToken, // also in body for mobile clients
      });
    } catch (err) {
      if (err instanceof AppError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code });
      }
      throw err;
    }
  });

  // POST /api/v1/auth/login
  fastify.post('/login', { config: BY_ADDRESS }, async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(422).send({
        error: 'Validation failed',
        code: 'VALIDATION_ERROR',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    try {
      const result = await authService.login(
        fastify,
        parsed.data,
        request.ip,
        request.headers['user-agent'] ?? null,
      );
      reply.setCookie('refreshToken', result.tokens.refreshToken, {
        httpOnly: true,
        secure: process.env['NODE_ENV'] === 'production',
        sameSite: 'strict',
        path: '/',
        maxAge: 60 * 60 * 24 * 7,
      });
      return reply.send({
        user:         result.user,
        accessToken:  result.tokens.accessToken,
        refreshToken: result.tokens.refreshToken, // also in body for mobile clients
      });
    } catch (err) {
      if (err instanceof AppError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code });
      }
      throw err;
    }
  });

  // POST /api/v1/auth/refresh
  // The phone app sends its token in the body, the web has only the httpOnly
  // cookie. The body counts first: app 1.0.0 lets the phone keep the cookie too,
  // and that can be older than the token it sends. An older token looks stolen
  // and would sign the person out everywhere.
  fastify.post('/refresh', { config: BY_ADDRESS }, async (request, reply) => {
    const bodyParsed = refreshSchema.safeParse(request.body);
    const bodyToken = bodyParsed.success ? bodyParsed.data.refreshToken : null;
    const rawRefreshToken = bodyToken ?? request.cookies?.['refreshToken'];

    if (!rawRefreshToken) {
      return reply.status(401).send({ error: 'Refresh token required', code: 'UNAUTHORIZED' });
    }

    try {
      const result = await authService.refreshTokens(
        fastify,
        rawRefreshToken,
        request.ip,
        request.headers['user-agent'] ?? null,
      );
      // A phone keeps its token in the Keychain or Keystore, and no cookie.
      if (bodyToken !== null) reply.clearCookie('refreshToken', { path: '/' });
      else reply.setCookie('refreshToken', result.tokens.refreshToken, {
        httpOnly: true,
        secure: process.env['NODE_ENV'] === 'production',
        sameSite: 'strict',
        path: '/',
        maxAge: 60 * 60 * 24 * 7,
      });
      return reply.send({
        user:         result.user,
        accessToken:  result.tokens.accessToken,
        refreshToken: result.tokens.refreshToken, // also in body for mobile clients
      });
    } catch (err) {
      if (err instanceof AppError) {
        // A refused refresh token is never valid again, so the browser drops
        // its cookie: it is not presented over and over (each presentation of
        // a token from a session ended after suspected theft ends the user's
        // sessions again). The phone app clears its stored tokens itself.
        // Not after losing a race: the winner may already have set a new one.
        if (err.statusCode === 401 && !(err instanceof authService.RefreshTokenSupersededError)) {
          reply.clearCookie('refreshToken', { path: '/' });
        }
        return reply.status(err.statusCode).send({ error: err.message, code: err.code });
      }
      throw err;
    }
  });

  // POST /api/v1/auth/logout
  // Also while the company is suspended: signing out only ends a session.
  fastify.post('/logout', { preHandler: [authenticateWith({ allowSuspendedCompany: true })] }, async (request, reply) => {
    const bodyParsed = logoutSchema.safeParse(request.body);
    // As for /refresh: the session that the phone names, not the one of an older cookie.
    const rawRefreshToken = bodyParsed.success ? bodyParsed.data.refreshToken : request.cookies?.['refreshToken'];

    if (rawRefreshToken) {
      await authService.logout(request.user.id, rawRefreshToken);
    }

    reply.clearCookie('refreshToken', { path: '/' });
    return reply.send({ message: 'Logged out successfully' });
  });

  // GET /api/v1/auth/me
  fastify.get('/me', { preHandler: [authenticate] }, async (request, reply) => {
    try {
      const user = await authService.getMe(request.user.id);
      return reply.send({ user });
    } catch (err) {
      if (err instanceof AppError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code });
      }
      throw err;
    }
  });

  // POST /api/v1/auth/forgot-password
  fastify.post('/forgot-password', {
    config: {
      ...BY_ADDRESS,
      rateLimit: { max: 5, timeWindow: 15 * 60 * 1000 },
    },
  }, async (request, reply) => {
    const GENERIC = 'If an account with that email exists, a reset link has been sent.';
    const parsed = forgotPasswordSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.send({ message: GENERIC });
    }
    try {
      const result = await authService.requestPasswordReset(parsed.data.email);
      const response: Record<string, unknown> = { message: GENERIC };
      if (result.devLink) response.devLink = result.devLink;
      return reply.send(response);
    } catch (err) {
      if (err instanceof AppError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code });
      }
      throw err;
    }
  });

  // POST /api/v1/auth/reset-password
  fastify.post('/reset-password', { config: BY_ADDRESS }, async (request, reply) => {
    const parsed = resetPasswordSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(422).send({
        error: 'Validation failed',
        code: 'VALIDATION_ERROR',
        details: parsed.error.flatten().fieldErrors,
      });
    }
    try {
      await authService.resetPassword(parsed.data.token, parsed.data.password);
      return reply.send({ message: 'Password reset successfully. Please sign in with your new password.' });
    } catch (err) {
      if (err instanceof AppError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code });
      }
      throw err;
    }
  });

  // PATCH /api/v1/auth/me/defaults
  fastify.patch('/me/defaults', { preHandler: [authenticate] }, async (request, reply) => {
    const parsed = updateDefaultsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(422).send({
        error: 'Validation failed',
        code: 'VALIDATION_ERROR',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    try {
      const user = await authService.updateDefaults(
        request.user.id,
        request.user.companyId,
        parsed.data,
      );
      return reply.send({ user });
    } catch (err) {
      if (err instanceof AppError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code });
      }
      throw err;
    }
  });
}
