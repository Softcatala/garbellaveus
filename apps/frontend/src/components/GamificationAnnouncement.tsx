import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { usePlayerPrefs } from '../playerPrefs';
import { ROUTES } from '../routes';

const SEEN_KEY = 'catvoice:gamification-announcement';

function seen(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === 'seen';
  } catch {
    return false;
  }
}

function markSeen() {
  try {
    localStorage.setItem(SEEN_KEY, 'seen');
  } catch {
    /* without storage the banner may show again next visit; harmless */
  }
}

// One-off notice for evaluators who were already answering clips before
// rankings existed: what's new, and an easy way to turn it all off.
export function GamificationAnnouncement() {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const { prefs, update } = usePlayerPrefs();
  const [dismissed, setDismissed] = useState(seen);
  const [optedOut, setOptedOut] = useState(false);
  const [busy, setBusy] = useState(false);

  const quietPages = [ROUTES.settings, ROUTES.confirmEmail, ROUTES.unsubscribeEmail];
  if (quietPages.includes(pathname as (typeof quietPages)[number])) return null;

  if (optedOut) {
    return (
      <div className="max-w-2xl mx-auto px-4 pt-4">
        <div className="bg-white border border-gray-200 rounded-2xl px-4 py-3 text-sm text-gray-700 flex items-start gap-3" role="status">
          <p className="flex-1">
            {t('announcement.optedOut')}{' '}
            <Link to={ROUTES.settings} className="text-brand-600 hover:underline">{t('announcement.settingsLink')}</Link>.
          </p>
          <button onClick={() => setOptedOut(false)} className="text-gray-400 hover:text-gray-600" aria-label={t('announcement.close')}>
            ✕
          </button>
        </div>
      </div>
    );
  }

  if (dismissed || !prefs || !prefs.returning || !prefs.gamificationEnabled) return null;

  const understood = () => {
    markSeen();
    setDismissed(true);
  };

  const preferNot = async () => {
    setBusy(true);
    try {
      await update({ gamificationEnabled: false, hiddenFromRanking: true });
      markSeen();
      setDismissed(true);
      setOptedOut(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-w-2xl mx-auto px-4 pt-4">
      <section className="bg-brand-100 border border-brand-200 rounded-2xl p-4 space-y-3" aria-labelledby="announcement-title">
        <div>
          <h2 id="announcement-title" className="font-semibold text-brand-700">
            {t('announcement.title')}
          </h2>
          <p className="text-sm text-gray-700 mt-1">
            {t('announcement.body', { alias: prefs.alias })}{' '}
            <Link to={ROUTES.ranking} onClick={understood} className="text-brand-700 font-medium hover:underline">
              {t('announcement.seeRanking')}
            </Link>
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button onClick={understood} disabled={busy} className="flex-1 sm:flex-none bg-brand-500 hover:bg-brand-600 disabled:opacity-40 text-white font-semibold py-2 px-5 rounded-lg transition">
            {t('announcement.understood')}
          </button>
          <button onClick={preferNot} disabled={busy} className="flex-1 sm:flex-none bg-white hover:bg-gray-50 disabled:opacity-40 text-gray-700 font-medium py-2 px-5 rounded-lg border border-gray-200 transition">
            {t('announcement.preferNot')}
          </button>
        </div>
      </section>
    </div>
  );
}
