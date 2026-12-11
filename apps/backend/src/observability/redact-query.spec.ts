import { redactQuery } from './redact-query';

describe('redactQuery', () => {
  it('drops token, username and email values but keeps everything else', () => {
    expect(redactQuery('token=v2.abc&dimension=dialect&username=uuid-1&Email=a%40b.cat&skip=')).toBe(
      'token=REDACTED&dimension=dialect&username=REDACTED&Email=REDACTED&skip=',
    );
  });
});
