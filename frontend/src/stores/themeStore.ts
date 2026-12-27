import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type ThemeMode = 'navy' | 'light';

export const THEME_STORAGE_KEY = 'krikbuzz-theme';

export function normalizeTheme(value: unknown): ThemeMode {
  return value === 'light' ? 'light' : 'navy';
}

export function applyThemeToDocument(theme: unknown): ThemeMode {
  const safeTheme = normalizeTheme(theme);
  if (typeof document === 'undefined') return safeTheme;
  const root = document.documentElement;
  root.setAttribute('data-theme', safeTheme);
  root.style.colorScheme = safeTheme === 'navy' ? 'dark' : 'light';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', safeTheme === 'navy' ? '#101D38' : '#F5F7FB');
  }
  return safeTheme;
}

export function readStoredTheme(): ThemeMode {
  if (typeof window === 'undefined') return 'navy';
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (!raw) return 'navy';
    const parsed = JSON.parse(raw) as { state?: { theme?: unknown } } | null;
    return normalizeTheme(parsed?.state?.theme);
  } catch {
    return 'navy';
  }
}

interface ThemeState {
  theme: ThemeMode;
  setTheme: (theme: unknown) => void;
  toggleTheme: () => void;
}

export const useThemeStore = create<ThemeState>()(
  persist(
    (set) => ({
      theme: 'navy',
      setTheme: (theme) => {
        const safeTheme = applyThemeToDocument(theme);
        set({ theme: safeTheme });
      },
      toggleTheme: () =>
        set((state) => {
          const next: ThemeMode = state.theme === 'navy' ? 'light' : 'navy';
          applyThemeToDocument(next);
          return { theme: next };
        }),
    }),
    {
      name: THEME_STORAGE_KEY,
      merge: (persistedState, currentState) => {
        const incoming = (persistedState as { theme?: unknown } | undefined)?.theme;
        const safeTheme = normalizeTheme(incoming);
        return { ...currentState, theme: safeTheme };
      },
      onRehydrateStorage: () => (state) => {
        const safeTheme = normalizeTheme(state?.theme);
        if (state && state.theme !== safeTheme) {
          state.theme = safeTheme;
        }
        applyThemeToDocument(safeTheme);
      },
    }
  )
);

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== THEME_STORAGE_KEY) return;
    const next = readStoredTheme();
    applyThemeToDocument(next);
    useThemeStore.setState({ theme: next });
  });
}
