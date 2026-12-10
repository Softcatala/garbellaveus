import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ROUTES } from '../routes';
import { usePlayerPrefs } from '../playerPrefs';

export function Header() {
  const { t } = useTranslation();
  const { gamificationOn } = usePlayerPrefs();

  return (
    <header className="bg-white border-b border-gray-100">
      <div className="max-w-5xl mx-auto px-4 py-3 flex items-center gap-2.5">
        <Link to="/" className="flex items-center gap-2.5">
          <img src="/logo.svg" alt="GarbellaVeus" className="w-8 h-8 rounded-lg" />
          <span className="font-bold text-gray-800">{t('home.title')}</span>
        </Link>
        <span className="hidden sm:inline text-gray-200">·</span>
        <a
          href="https://www.softcatala.org/"
          target="_blank"
          rel="noreferrer"
          className="hidden sm:inline text-xs text-gray-400 hover:text-brand-600 transition"
        >
          {t('header.by')}
        </a>
        {gamificationOn && (
        <Link
          to={ROUTES.ranking}
          className="ml-auto text-sm font-medium text-gray-600 hover:text-brand-600 transition"
        >
          {t('header.ranking')}
        </Link>
        )}
      </div>
    </header>
  );
}
