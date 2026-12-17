import { UnauthorizedException } from '@nestjs/common';
import { hasValidApiKey, requireApiKeyForPipelineIdentity } from './api-key.guard';

describe('API key helpers', () => {
  const saved = process.env.API_KEY;
  beforeAll(() => {
    process.env.API_KEY = 'k'.repeat(48);
  });
  afterAll(() => {
    process.env.API_KEY = saved;
  });

  it('accepts only the configured key', () => {
    expect(hasValidApiKey('k'.repeat(48))).toBe(true);
    expect(hasValidApiKey('k')).toBe(false);
    expect(hasValidApiKey(undefined)).toBe(false);
    process.env.API_KEY = '';
    expect(hasValidApiKey('')).toBe(false);
    process.env.API_KEY = 'k'.repeat(48);
  });

  it('needs the key to write as a pipeline identity, not as a player', () => {
    for (const name of ['derivat-de-poblacio', 'lid-mms', 'LID-voxlingua', ' lid-signal ']) {
      expect(() => requireApiKeyForPipelineIdentity(name, undefined)).toThrow(UnauthorizedException);
      expect(() => requireApiKeyForPipelineIdentity(name, 'k'.repeat(48))).not.toThrow();
    }
    // Browser UUIDs and the names pre-July-2026 players chose stay open.
    for (const name of ['8033c6fa-8843-4ed3-98a6-87c49ea4dc54', 'ciaran', 'lid']) {
      expect(() => requireApiKeyForPipelineIdentity(name, undefined)).not.toThrow();
    }
  });
});
