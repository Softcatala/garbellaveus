// Waits until the deployed API reports the expected build in x-app-version.
// The GitLab deploy job only triggers the compose project, so the new
// containers come up a few minutes after it finishes.
// Usage: node scripts/wait-for-version.js <short-sha> [timeout-seconds]
const want = (process.argv[2] || '').slice(0, 8);
const timeoutMs = Number(process.argv[3] || 900) * 1000;
const site = (process.env.FAT_BASE_URL || 'https://garbellaveus.softcatala.org').replace(/\/$/, '');
const api = (process.env.FAT_API_URL || `${site}/api`).replace(/\/$/, '');

if (!/^[0-9a-f]{8}$/.test(want)) {
  console.error(`expected an 8-character commit sha, got "${process.argv[2] || ''}"`);
  process.exit(2);
}

(async () => {
  const started = Date.now();
  let seen = '';
  let diagnosed = false;
  while (Date.now() - started < timeoutMs) {
    try {
      const r = await fetch(`${api}/health`, { signal: AbortSignal.timeout(10_000) });
      seen = r.headers.get('x-app-version') || `HTTP ${r.status}`;
      if (r.ok && seen.startsWith(want)) {
        console.log(`${api} is serving ${seen} after ${Math.round((Date.now() - started) / 1000)} s`);
        return;
      }
    } catch (error) {
      // `fetch failed` hides the reason in error.cause (DNS, refused, timeout...).
      const cause = error.cause || {};
      seen = [error.name, cause.code, cause.message].filter(Boolean).join(' ');
      if (!diagnosed) {
        diagnosed = true;
        try {
          const { hostname } = new URL(api);
          console.log(`dns lookup ${hostname}:`, JSON.stringify(await require('node:dns').promises.lookup(hostname, { all: true })));
        } catch (dnsError) {
          console.log(`dns lookup failed: ${dnsError.code || dnsError.message}`);
        }
      }
    }
    console.log(`waiting for ${want}, currently ${seen}`);
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
  console.error(`gave up after ${timeoutMs / 1000} s: ${api} still serves ${seen}`);
  process.exit(1);
})();
