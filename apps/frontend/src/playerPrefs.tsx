import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api } from './api';
import type { PlayerPreferences } from './types';

// The player's ranking/gamification settings, shared by the header, the
// evaluate page, the ranking page, the announcement banner and the settings
// page. Kept on the server (per player, across linked browsers), not in
// localStorage, so the choice follows them and reminder emails can honour it.

interface PrefsState {
  prefs: PlayerPreferences | null; // null while loading
  // True only once loaded and enabled, so opted-out players never see a flash
  // of rankings while the request is in flight.
  gamificationOn: boolean;
  update: (changes: Partial<Pick<PlayerPreferences, 'gamificationEnabled' | 'hiddenFromRanking'>>) => Promise<void>;
  refresh: () => Promise<void>;
}

const PrefsContext = createContext<PrefsState | null>(null);

export function PlayerPrefsProvider({ username, children }: { username: string; children: ReactNode }) {
  const [prefs, setPrefs] = useState<PlayerPreferences | null>(null);

  const refresh = useCallback(async () => {
    try {
      setPrefs(await api.getPreferences(username));
    } catch {
      // Rankings are optional: if this fails, behave as for a new player.
      setPrefs((p) => p ?? { alias: null, gamificationEnabled: true, hiddenFromRanking: false, returning: false });
    }
  }, [username]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const update = useCallback(
    async (changes: Partial<Pick<PlayerPreferences, 'gamificationEnabled' | 'hiddenFromRanking'>>) => {
      setPrefs(await api.setPreferences(username, changes));
    },
    [username],
  );

  return (
    <PrefsContext.Provider value={{ prefs, gamificationOn: prefs?.gamificationEnabled === true, update, refresh }}>
      {children}
    </PrefsContext.Provider>
  );
}

export function usePlayerPrefs(): PrefsState {
  const ctx = useContext(PrefsContext);
  if (!ctx) throw new Error('usePlayerPrefs needs a PlayerPrefsProvider');
  return ctx;
}
