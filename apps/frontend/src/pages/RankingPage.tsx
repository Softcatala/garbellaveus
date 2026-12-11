import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import type { RankingRow, RankingView } from '../types';
import { ROUTES } from '../routes';
import { GoalBar, LevelBar } from '../components/PlayerProgress';
import { usePlayerPrefs } from '../playerPrefs';

interface Props {
  username: string;
}

type Board = 'weekly' | 'allTime';
const BOARD_KEY = 'catvoice:ranking-board';

function readBoard(): Board {
  try {
    return localStorage.getItem(BOARD_KEY) === 'allTime' ? 'allTime' : 'weekly';
  } catch {
    return 'weekly';
  }
}

function RankingTable({ rows, empty }: { rows: RankingRow[]; empty: string }) {
  const { t } = useTranslation();
  if (rows.length === 0) return <p className="text-sm text-gray-500 py-6 text-center">{empty}</p>;
  return (
    <>
    <div className="flex items-center gap-3 px-3 pb-1 text-xs uppercase tracking-wide text-gray-400" aria-hidden="true">
      <span className="w-8 text-right">#</span>
      <span className="flex-1">{t('ranking.colName')}</span>
      <span className="shrink-0">{t('ranking.colLevel')}</span>
      <span className="w-12 text-right">{t('ranking.colPoints')}</span>
    </div>
    <ol className="divide-y divide-gray-100">
      {rows.map((row, i) => {
        const gap = i > 0 && row.position > rows[i - 1].position + 1;
        return (
          <li key={`${row.rank}-${row.alias}`}>
            {gap && <div className="text-center text-gray-300 text-xs py-1">⋯</div>}
            <div
              className={`flex items-center gap-3 px-3 py-2.5 rounded-lg ${row.me ? 'bg-brand-100' : ''}`}
              aria-current={row.me ? 'true' : undefined}
            >
              <span className="w-8 text-right font-semibold text-gray-500 tabular-nums">{row.rank}</span>
              <span className={`flex-1 min-w-0 truncate ${row.me ? 'font-semibold text-gray-900' : 'text-gray-800'}`}>
                {row.alias}
                {row.me && <span className="ml-2 text-xs font-normal text-brand-700">{t('ranking.you')}</span>}
              </span>
              <span className="shrink-0 text-xs px-2 py-0.5 rounded-full bg-gray-100 text-gray-600 tabular-nums">
                {t('ranking.levelShort', { level: row.level })}
              </span>
              <span className="w-12 text-right text-sm text-gray-700 tabular-nums" aria-label={t('ranking.points', { count: row.points })}>
                {row.points}
              </span>
            </div>
          </li>
        );
      })}
    </ol>
    </>
  );
}

export function RankingPage({ username }: Props) {
  const { t } = useTranslation();
  const { prefs, gamificationOn } = usePlayerPrefs();
  const [view, setView] = useState<RankingView | null>(null);
  const [error, setError] = useState('');
  const [board, setBoard] = useState<Board>(readBoard);

  const load = () =>
    api
      .getRanking(username)
      .then(setView)
      .catch((e) => setError(String(e)));

  useEffect(() => {
    load();
  }, [username, prefs?.hiddenFromRanking]);

  const chooseBoard = (b: Board) => {
    setBoard(b);
    try {
      localStorage.setItem(BOARD_KEY, b);
    } catch {
      /* remembered per browser only when storage is available */
    }
  };

  const me = view?.me ?? null;

  if (prefs && !gamificationOn) {
    return (
      <div className="max-w-2xl mx-auto px-4 py-8 space-y-4">
        <h1 className="text-2xl font-bold text-gray-800">{t('ranking.title')}</h1>
        <p className="text-gray-700">{t('ranking.turnedOff')}</p>
        <Link to={ROUTES.settings} className="text-brand-600 hover:underline">{t('ranking.settingsLink')}</Link>
      </div>
    );
  }

  return (
    <div className="max-w-2xl mx-auto px-4 py-8 space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-800">{t('ranking.title')}</h1>
        <p className="text-sm text-gray-500 mt-1">{t('ranking.subtitle')}</p>
      </div>

      {error && <div className="text-red-500 text-sm p-3 bg-red-50 rounded-lg">{error}</div>}

      {view && !me && (
        <div className="bg-white rounded-2xl border border-gray-200 p-5 text-center space-y-3">
          <p className="text-gray-700">{t('ranking.notYet')}</p>
          <Link to={ROUTES.evaluate} className="btn-primary inline-block">
            {t('ranking.startEvaluating')}
          </Link>
        </div>
      )}

      {me && (
        <section className="bg-white rounded-2xl border border-gray-200 p-5 space-y-4" aria-label={t('ranking.yourProgress')}>
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="min-w-0">
              <div className="text-xs uppercase tracking-wide text-gray-400">{t('ranking.youAre')}</div>
              <div className="text-xl font-bold text-gray-900">{me.alias}</div>
            </div>
            <span className="text-sm font-semibold px-3 py-1 rounded-full bg-brand-100 text-brand-700">
              {t('ranking.level', { level: me.level })}
            </span>
          </div>

          <div>
            <LevelBar me={me} />
            <div className="mt-1.5 text-xs text-gray-500 tabular-nums">
              {t('ranking.toNextLevel', { points: me.points, next: me.nextLevelAt, level: me.level + 1 })}
            </div>
          </div>

          <div className="border-t border-gray-100 pt-4 space-y-3">
            <h2 className="text-xs uppercase tracking-wide text-gray-400">{t('goals.title')}</h2>
            {([
              ['today', me.goals.daily],
              ['thisWeek', me.goals.weekly],
            ] as const).map(([key, g]) => (
              <div key={key}>
                <div className="flex justify-between text-sm mb-1">
                  <span className={g.done >= g.target ? 'text-green-700 font-medium' : 'text-gray-700'}>
                    {t(key === 'today' ? 'goals.daily' : 'goals.weekly')}
                    {g.done >= g.target && ` · ${t('goals.met')}`}
                  </span>
                  <span className="tabular-nums text-gray-600">
                    {g.done} / {g.target}
                  </span>
                </div>
                <GoalBar done={g.done} target={g.target} label={t(key === 'today' ? 'goals.daily' : 'goals.weekly')} />
              </div>
            ))}
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div className="rounded-xl bg-gray-50 p-3">
                <div className="text-xs text-gray-500">{t('goals.currentStreak')}</div>
                <div className="font-semibold text-gray-800 tabular-nums">{t('goals.days', { count: me.goals.currentStreak })}</div>
              </div>
              <div className="rounded-xl bg-gray-50 p-3">
                <div className="text-xs text-gray-500">{t('goals.bestStreak')}</div>
                <div className="font-semibold text-gray-800 tabular-nums">{t('goals.days', { count: me.goals.bestStreak })}</div>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 text-sm">
            <div className="rounded-xl bg-gray-50 p-3">
              <div className="text-xs text-gray-500">{t('ranking.thisWeek')}</div>
              <div className="font-semibold text-gray-800 tabular-nums">
                {me.weeklyRank ? t('ranking.rankOf', { rank: me.weeklyRank, total: me.weeklyTotal }) : t('ranking.noPointsThisWeek')}
              </div>
              <div className="text-xs text-gray-500 tabular-nums">{t('ranking.points', { count: me.weeklyPoints })}</div>
            </div>
            <div className="rounded-xl bg-gray-50 p-3">
              <div className="text-xs text-gray-500">{t('ranking.allTime')}</div>
              <div className="font-semibold text-gray-800 tabular-nums">{t('ranking.rankOf', { rank: me.rank, total: me.total })}</div>
              <div className="text-xs text-gray-500 tabular-nums">{t('ranking.points', { count: me.points })}</div>
            </div>
          </div>

          {me.weeklyRank === 1 && me.weeklyTotal > 1 && (
            <p className="text-sm font-semibold text-brand-700">{t('ranking.topThisWeek')}</p>
          )}
          {me.ahead && <p className="text-sm text-gray-700">{t('ranking.ahead', { count: me.ahead.gap, alias: me.ahead.alias })}</p>}
          {me.hidden && <p className="text-xs text-gray-500">{t('ranking.hiddenNote')}</p>}
        </section>
      )}

      {view && view.streaks.length > 0 && (
        <section className="bg-white rounded-2xl border border-gray-200 p-5" aria-labelledby="streaks-title">
          <h2 id="streaks-title" className="font-semibold text-gray-800">{t('goals.streaksTitle')}</h2>
          <p className="text-sm text-gray-500 mb-3">{t('goals.streaksHint', { count: me?.goals.daily.target ?? 10 })}</p>
          <ol className="space-y-1">
            {view.streaks.map((row) => (
              <li
                key={`${row.rank}-${row.alias}`}
                className={`flex items-center gap-3 px-3 py-2 rounded-lg ${row.me ? 'bg-brand-100' : ''}`}
                aria-current={row.me ? 'true' : undefined}
              >
                <span className="w-6 text-right font-semibold text-gray-500 tabular-nums">{row.rank}</span>
                <span className={`flex-1 min-w-0 truncate ${row.me ? 'font-semibold text-gray-900' : 'text-gray-800'}`}>
                  {row.rank === 1 && <span aria-hidden="true">🔥 </span>}
                  {row.alias}
                  {row.me && <span className="ml-2 text-xs font-normal text-brand-700">{t('ranking.you')}</span>}
                </span>
                <span className="shrink-0 text-sm text-gray-700 tabular-nums">{t('goals.days', { count: row.days })}</span>
              </li>
            ))}
          </ol>
        </section>
      )}

      {view && (
        <section className="bg-white rounded-2xl border border-gray-200 p-3">
          <div className="flex gap-1 p-1 bg-gray-100 rounded-xl mb-2" role="tablist">
            {(['weekly', 'allTime'] as const).map((b) => (
              <button
                key={b}
                role="tab"
                aria-selected={board === b}
                onClick={() => chooseBoard(b)}
                className={`flex-1 py-2 rounded-lg text-sm font-medium transition ${
                  board === b ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'
                }`}
              >
                {t(b === 'weekly' ? 'ranking.thisWeek' : 'ranking.allTime')}
              </button>
            ))}
          </div>
          <RankingTable
            rows={board === 'weekly' ? view.weekly : view.allTime}
            empty={t(board === 'weekly' ? 'ranking.emptyWeek' : 'ranking.emptyAllTime')}
          />
        </section>
      )}

      <section className="text-sm text-gray-600 space-y-2">
        <h2 className="font-semibold text-gray-800">{t('ranking.howTitle')}</h2>
        <ul className="list-disc pl-5 space-y-1">
          <li>{t('goals.howGoals')}</li>
          <li>{t('goals.howStreak')}</li>
          <li>{t('ranking.howAnswer')}</li>
          <li>{t('ranking.howCorrection')}</li>
          <li>{t('ranking.howAgreement')}</li>
          <li>{t('ranking.howLevels')}</li>
          <li>{t('ranking.howWeek')}</li>
          <li>{t('ranking.howAnonymous')}</li>
        </ul>
      </section>

      <p className="text-sm text-gray-500">
        {t('ranking.settingsHint')}{' '}
        <Link to={ROUTES.settings} className="text-brand-600 hover:underline">{t('ranking.settingsLink')}</Link>.
      </p>
    </div>
  );
}
