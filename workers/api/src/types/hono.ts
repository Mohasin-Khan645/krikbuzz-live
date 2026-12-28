import type { Env } from './env.js';
import type { AuthUser } from '../utils/jwt.js';

export interface AppVariables {
  user?: AuthUser;
  tokenJti?: string;
  tokenExp?: number;
}

export type AppEnv = {
  Bindings: Env;
  Variables: AppVariables;
};
