export interface Clip {
  clipId: string;
  sourceId: string;
  duration: number;
  start: number;
  end: number;
  gender: string;
  candidate1: string;
  candidate2: string;
  ytUrl: string;
  license: string;
  tarFile: number | null;
  tarOffset: number | null;
  tarSize: number | null;
  detectedDialect: string | null;
  detectedLanguage: string | null;
  isRelevant: boolean | null;
}

export interface Transcription {
  id: number;
  clipId: string;
  origin: string; // 'claude' | 'gemini' | 'human' | 'candidate_1' | 'candidate_2'
  text: string;
  metadata: string | null; // JSON
  createdAt: string;
}

export interface Vote {
  id: number;
  clipId: string;
  dimension: string;
  targetId: string | null;
  username: string;
  value: number;
  createdAt: string;
}

export interface VoteSummary {
  dimension: string;
  targetId: string | null;
  netVotes: number;
  isGolden: boolean;
}

export interface UniqueTranscription {
  representativeId: number;
  text: string;
  origins: string[];
  hasAgreement: boolean;
}

export interface ClipWithBest {
  clip: Clip;
  bestTranscription: Transcription | null;
  voteSummary: Record<string, number>;
}

export type Dimension = 'transcription' | 'gender' | 'dialect';

export const DIMENSIONS: Dimension[] = ['transcription', 'gender', 'dialect'];

export const GENDER_VALUES = ['male', 'female'] as const;

export const DIALECT_VALUES = [
  'central',
  'valencian',
  'balearic',
  'northwestern',
  'eastern',
  'western',
  'septentrional',
  'alguerès',
] as const;

export const IRRELEVANT_REASONS = [
  'not_catalan',
  'multiple_speakers',
  'code_switching',
  'no_speech',
  'unintelligible',
] as const;

export type IrrelevantReason = (typeof IRRELEVANT_REASONS)[number];

// Anonymous rankings (GET /ranking). Aliases only, never a UUID.
export interface RankingRow {
  rank: number;
  position: number;
  alias: string;
  level: number;
  points: number;
  me: boolean;
}

export interface RankingMe {
  alias: string;
  level: number;
  points: number;
  levelStart: number;
  nextLevelAt: number;
  rank: number;
  total: number;
  weeklyPoints: number;
  weeklyRank: number | null;
  weeklyTotal: number;
  hidden: boolean;
  ahead: { alias: string; gap: number } | null;
  goals: Goals;
}

export interface Goals {
  daily: { done: number; target: number };
  weekly: { done: number; target: number };
  currentStreak: number;
  bestStreak: number;
}

export interface StreakRow {
  rank: number;
  alias: string;
  days: number;
  me: boolean;
}

export interface RankingView {
  me: RankingMe | null;
  allTime: RankingRow[];
  weekly: RankingRow[];
  streaks: StreakRow[];
  weekStartsAt: string;
}

export interface PlayerPreferences {
  alias: string | null;
  gamificationEnabled: boolean;
  hiddenFromRanking: boolean;
  returning: boolean;
}
