import type { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { Prisma } from '@prisma/client';
import { logger } from '../lib/logger.js';

export class HttpError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface BodyParserError extends Error {
  status?: number;
  statusCode?: number;
  type?: string;
  expose?: boolean;
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    return;
  }

  // Handle Express body-parser errors (malformed JSON -> 400, oversized body -> 413)
  if (err && typeof err === 'object') {
    const bpErr = err as BodyParserError;
    if (bpErr.type === 'entity.parse.failed' || (err instanceof SyntaxError && (bpErr.status === 400 || bpErr.statusCode === 400))) {
      res.status(400).json({ error: 'Malformed JSON request body' });
      return;
    }
    if (bpErr.type === 'entity.too.large' || bpErr.status === 413 || bpErr.statusCode === 413) {
      res.status(413).json({ error: 'Request payload too large' });
      return;
    }
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'Validation failed',
      details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
    return;
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      res.status(409).json({ error: 'A record with these unique fields already exists' });
      return;
    }
    if (err.code === 'P2025') {
      res.status(404).json({ error: 'Requested record not found' });
      return;
    }
  }

  // Never leak stack traces, SQL, secrets, or internal file paths to clients
  logger.error('Unhandled request error', {
    err: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  });

  res.status(500).json({ error: 'Internal server error' });
}
