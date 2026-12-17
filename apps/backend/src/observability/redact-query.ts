// Parameters whose values must never reach traces or logs: emailed tokens
// (which identify a subscriber), player UUIDs (a player's only credential)
// and addresses.
const SENSITIVE = new Set(['token', 'username', 'email']);

export function redactQuery(query: string): string {
  return query
    .split('&')
    .map((pair) => {
      const name = pair.split('=')[0];
      return SENSITIVE.has(decodeURIComponent(name).toLowerCase()) ? `${name}=REDACTED` : pair;
    })
    .join('&');
}
