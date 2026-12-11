import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'crypto';

// Gates pipeline-only mutating routes (bulk clip/tar-index writes, deletes) —
// never called from the public frontend, only from scripts/*.py. See
// CLAUDE.md's API Reference for which routes this applies to.
@Injectable()
export class ApiKeyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    requireApiKey(request.headers['x-api-key']);
    return true;
  }
}

export function hasValidApiKey(provided: unknown): boolean {
  const expected = process.env.API_KEY;
  return !!expected && typeof provided === 'string' && constantTimeEquals(provided, expected);
}

export function requireApiKey(provided: unknown): void {
  if (!hasValidApiKey(provided)) throw new UnauthorizedException('missing or invalid API key');
}

// Identities the pipeline scripts write as (scripts/infer_dialect.py,
// scripts/language_id). Their votes and flags are trusted in ways a player's are
// not (they surface dialect candidates and, two flags at a time, hide clips),
// so writing as one needs the API key. Players stay open: browsers send a
// random UUID, and players from before July 2026 kept the name they chose.
const PIPELINE_IDENTITY = /^(derivat-de-poblacio|lid-.+)$/i;

export function requireApiKeyForPipelineIdentity(username: string, provided: unknown): void {
  if (PIPELINE_IDENTITY.test(username.trim())) requireApiKey(provided);
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
