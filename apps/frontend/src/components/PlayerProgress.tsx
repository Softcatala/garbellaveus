import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import type { RankingMe } from '../types';
import { ROUTES } from '../routes';

interface Props {
  username: string;
  // Changes whenever the evaluator moves to another clip, i.e. after each answer.
  refreshKey: string | undefined;
}

export function LevelBar({ me }: { me: RankingMe }) {
  const span = me.nextLevelAt - me.levelStart;
  const pct = span > 0 ? Math.min(100, Math.max(0, ((me.points - me.levelStart) / span) * 100)) : 100;
  return (
    <div className="h-2 rounded-full bg-gray-100 overflow-hidden" role="presentation">
      <div className="h-full rounded-full bg-brand-500 transition-all duration-500" style={{ width: `${pct}%` }} />
    </div>
  );
}

// Compact strip above the clip: alias, level, progress to the next level and
// rank, refreshed after every answer. Announces a level-up for a few seconds.
export function PlayerProgress({ username, refreshKey }: Props) {
  const { t } = useTranslation();
  const [me, setMe] = useState<RankingMe | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [levelUp, setLevelUp] = useState<number | null>(null);
  const lastLevel = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getRanking(username)
      .then((view) => {
        if (cancelled) return;
        const next = view.me;
        if (next && lastLevel.current !== null && next.level > lastLevel.current) {
          setLevelUp(next.level);
          setTimeout(() => setLevelUp(null), 5000);
        }
        lastLevel.current = next?.level ?? null;
        setMe(next);
        setLoaded(true);
      })
      .catch(() => {
        /* the strip is a nicety: evaluation carries on without it */
      });
    return () => {
      cancelled = true;
    };
  }, [username, refreshKey]);

  if (!loaded) return null;

  if (!me) {
    return (
      <p className="text-xs text-gray-500 mb-4">
        {t('ranking.strip.firstAnswer')}{' '}
        <Link to={ROUTES.ranking} className="text-brand-600 hover:underline">
          {t('ranking.strip.seeRanking')}
        </Link>
      </p>
    );
  }

  return (
    <div className="mb-4 space-y-2">
      {levelUp && (
        <div className="text-sm text-center font-semibold text-brand-700 bg-brand-100 rounded-xl py-2" role="status">
          {t('ranking.strip.levelUp', { level: levelUp })}
        </div>
      )}
      <Link
        to={ROUTES.ranking}
        className="block bg-white rounded-xl border border-gray-200 hover:border-brand-300 px-4 py-2.5 transition"
        title={t('ranking.strip.title')}
      >
        <div className="flex items-baseline justify-between gap-3 mb-1.5 text-sm">
          <span className="min-w-0 truncate">
            <span className="font-semibold text-gray-800">{me.alias}</span>
            <span className="text-gray-400"> · </span>
            <span className="text-gray-600">{t('ranking.level', { level: me.level })}</span>
          </span>
          <span className="shrink-0 text-gray-600 tabular-nums">
            {me.weeklyRank === 1 && me.weeklyTotal > 1
              ? t('ranking.strip.topThisWeek')
              : t('ranking.rankOf', { rank: me.rank, total: me.total })}
          </span>
        </div>
        <div className="flex items-center gap-3">
          <div className="flex-1">
            <LevelBar me={me} />
          </div>
          <span
            className="shrink-0 text-xs text-gray-500 tabular-nums"
            title={t('ranking.toNextLevel', { points: me.points, next: me.nextLevelAt, level: me.level + 1 })}
          >
            {me.points} / {me.nextLevelAt}
          </span>
        </div>
      </Link>
    </div>
  );
}
