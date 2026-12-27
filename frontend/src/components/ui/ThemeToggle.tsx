import { Moon, Sun } from 'lucide-react';
import { useThemeStore } from '../../stores/themeStore';

/**
 * Single theme toggle wired directly to useThemeStore.
 * Shows the DESTINATION theme label so users know exactly what clicking will activate.
 */
export function ThemeToggle({ className = '' }: { className?: string }) {
  const theme = useThemeStore((s) => s.theme);
  const toggleTheme = useThemeStore((s) => s.toggleTheme);
  const isNavy = theme === 'navy';

  return (
    <button
      type="button"
      data-testid="theme-toggle"
      onClick={toggleTheme}
      aria-pressed={isNavy}
      aria-label={isNavy ? 'Switch to light theme' : 'Switch to navy theme'}
      title={isNavy ? 'Switch to light theme' : 'Switch to navy theme'}
      className={`inline-flex items-center justify-center gap-1.5 h-8 px-2.5 rounded-sm border border-divider-strong bg-elevated text-ink hover:border-accent transition-colors cursor-pointer shrink-0 select-none ${className}`}
    >
      {isNavy ? (
        <>
          <Sun className="h-3.5 w-3.5 text-accent shrink-0" aria-hidden="true" />
          <span className="hidden sm:inline text-[11px] font-medium">Light</span>
        </>
      ) : (
        <>
          <Moon className="h-3.5 w-3.5 text-accent shrink-0" aria-hidden="true" />
          <span className="hidden sm:inline text-[11px] font-medium">Navy</span>
        </>
      )}
    </button>
  );
}
