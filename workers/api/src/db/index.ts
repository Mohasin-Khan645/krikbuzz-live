import { drizzle, type DrizzleD1Database } from 'drizzle-orm/d1';
import { schema } from './schema.js';

export type AppDb = DrizzleD1Database<typeof schema>;

export function createDb(d1: D1Database): AppDb {
  return drizzle(d1, { schema });
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function generateId(): string {
  return crypto.randomUUID();
}
