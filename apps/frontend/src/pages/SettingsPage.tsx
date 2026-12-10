import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { usePlayerPrefs } from '../playerPrefs';
import { ROUTES } from '../routes';

function Toggle({ id, label, hint, checked, disabled, onChange }: {
  id: string;
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label htmlFor={id} className="flex items-start gap-3 py-3 cursor-pointer">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-1 h-4 w-4 accent-brand-500"
      />
      <span>
        <span className="block text-gray-800 font-medium">{label}</span>
        <span className="block text-sm text-gray-500">{hint}</span>
      </span>
    </label>
  );
}

export function SettingsPage() {
  const { t } = useTranslation();
  const { prefs, update, refresh } = usePlayerPrefs();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  // The alias is created on the first answer, so re-read on arrival.
  useEffect(() => {
    refresh();
  }, [refresh]);

  const change = async (changes: Parameters<typeof update>[0]) => {
    setSaving(true);
    setSaved(false);
    setError('');
    try {
      await update(changes);
      setSaved(true);
    } catch {
      setError(t('settings.error'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-2xl mx-auto px-4 py-8 space-y-6">
      <h1 className="text-2xl font-bold text-gray-800">{t('settings.title')}</h1>

      <section className="bg-white rounded-2xl border border-gray-200 p-5">
        <h2 className="font-semibold text-gray-800">{t('settings.nameTitle')}</h2>
        {prefs?.alias ? (
          <p className="text-xl font-bold text-gray-900 mt-2">{prefs.alias}</p>
        ) : (
          <p className="text-gray-600 mt-2">{t('settings.noNameYet')}</p>
        )}
        <p className="text-sm text-gray-500 mt-2">{t('settings.nameFixed')}</p>
      </section>

      <section className="bg-white rounded-2xl border border-gray-200 px-5 py-2 divide-y divide-gray-100">
        <Toggle
          id="setting-gamification"
          label={t('settings.gamificationLabel')}
          hint={t('settings.gamificationHint')}
          checked={prefs?.gamificationEnabled ?? true}
          disabled={!prefs || saving}
          onChange={(on) => change({ gamificationEnabled: on })}
        />
        <Toggle
          id="setting-public"
          label={t('settings.publicLabel')}
          hint={t('settings.publicHint')}
          checked={!(prefs?.hiddenFromRanking ?? false)}
          disabled={!prefs || saving}
          onChange={(on) => change({ hiddenFromRanking: !on })}
        />
      </section>

      <div className="text-sm min-h-5" role="status">
        {saved && <span className="text-green-700">{t('settings.saved')}</span>}
        {error && <span className="text-red-600">{error}</span>}
      </div>

      <p className="text-sm text-gray-500">{t('settings.deviceNote')}</p>

      {prefs?.gamificationEnabled && (
        <Link to={ROUTES.ranking} className="text-sm text-brand-600 hover:underline">
          {t('settings.seeRanking')}
        </Link>
      )}
    </div>
  );
}
