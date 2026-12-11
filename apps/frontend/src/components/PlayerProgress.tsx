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

export function GoalBar({ done, target, label }: { done: number; target: number; label: string }) {
  const pct = target > 0 ? Math.min(100, (done / target) * 100) : 100;
  const complete = done >= target;
  return (
    <div
      className="h-2 rounded-full bg-gray-100 overflow-hidden"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={target}
      aria-valuenow={Math.min(done, target)}
    >
      <div
        className={`h-full rounded-full transition-all duration-500 ${complete ? 'bg-green-600' : 'bg-brand-500'}`}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

export function LevelBar({ me }: { me: RankingMe }) {
  const { t } = useTranslation();
  return (
    <GoalBar
      done={me.points - me.levelStart}
      target={me.nextLevelAt - me.levelStart}
      label={t('ranking.toNextLevel', { points: me.points, next: me.nextLevelAt, level: me.level + 1 })}
    />
  );
}

// Strip above the clip: today's goal (a quick, daily reward), with the streak,
// the weekly goal and the rank underneath. Refreshed after every answer, and
// it celebrates the moment a goal is reached.
export function PlayerProgress({ username, refreshKey }: Props) {
  const { t } = useTranslation();
  const [me, setMe] = useState<RankingMe | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [celebration, setCelebration] = useState<string | null>(null);
  const last = useRef<RankingMe | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getRanking(username)
      .then((view) => {
        if (cancelled) return;
        const next = view.me;
        const prev = last.current;
        if (next && prev) {
          const crossed = (before: number, after: number, target: number) => before < target && after >= target;
          let message: string | null = null;
          if (crossed(prev.goals.weekly.done, next.goals.weekly.done, next.goals.weekly.target)) message = t('goals.weeklyDone');
          else if (crossed(prev.goals.daily.done, next.goals.daily.done, next.goals.daily.target))
            message = t('goals.dailyDone', { count: next.goals.currentStreak });
          else if (next.level > prev.level) message = t('ranking.strip.levelUp', { level: next.level });
          if (message) {
            setCelebration(message);
            setTimeout(() => setCelebration(null), 5000);
          }
        }
        last.current = next;
        setMe(next);
        setLoaded(true);
      })
      .catch(() => {
        /* the strip is a nicety: evaluation carries on without it */
      });
    return () => {
      cancelled = true;
    };
  }, [username, refreshKey, t]);

  if (!loaded) return null;

  if (!me) {
    return (
      <p className="text-xs text-gray-500 mb-4">
        {t('goals.firstAnswer')}{' '}
        <Link to={ROUTES.ranking} className="text-brand-600 hover:underline">
          {t('ranking.strip.seeRanking')}
        </Link>
      </p>
    );
  }

  const { daily, weekly, currentStreak } = me.goals;
  const dailyMet = daily.done >= daily.target;
  const details = [
    currentStreak > 0 ? t('goals.streak', { count: currentStreak }) : null,
    weekly.done >= weekly.target ? t('goals.weekMet') : t('goals.weekShort', { done: weekly.done, target: weekly.target }),
    me.weeklyRank === 1 && me.weeklyTotal > 1 ? t('ranking.strip.topThisWeek') : t('ranking.rankOf', { rank: me.rank, total: me.total }),
  ].filter(Boolean);

  return (
    <div className="mb-4 space-y-2">
      {celebration && (
        <div className="text-sm text-center font-semibold text-green-800 bg-green-100 rounded-xl py-2" role="status">
          {celebration}
        </div>
      )}
      <Link
        to={ROUTES.ranking}
        className="block bg-white rounded-xl border border-gray-200 hover:border-brand-300 px-4 py-2.5 transition"
        title={t('ranking.strip.title')}
      >
        <div className="flex items-baseline justify-between gap-3 mb-1.5 text-sm">
          <span className={`font-semibold ${dailyMet ? 'text-green-700' : 'text-gray-800'}`}>
            {dailyMet ? t('goals.todayMet') : t('goals.today')}
          </span>
          <span className="shrink-0 text-gray-600 tabular-nums">
            {daily.done} / {daily.target}
          </span>
        </div>
        <GoalBar done={daily.done} target={daily.target} label={t('goals.today')} />
        <div className="mt-1.5 text-xs text-gray-500 tabular-nums">{details.join(' · ')}</div>
      </Link>
    </div>
  );
}
