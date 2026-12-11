// What counts as agreement ("golden" / "validat") on a clip.

// Usernames used by scripts that cast votes programmatically rather than
// real evaluators (e.g. scripts/infer_dialect.py's town-derived dialect
// votes). Their votes still surface a candidate for people to confirm or
// reject, but never count towards agreement or stats.
export const SYSTEM_VOTE_USERNAMES = ['derivat-de-poblacio'];

// A candidate is settled once real people give it this many net votes.
export const GOLDEN_THRESHOLD = 2;
