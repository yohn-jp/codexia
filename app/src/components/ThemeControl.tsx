import { useState } from 'react';
import { applyThemeMode, loadThemeMode, persistThemeMode, type SelectableThemeMode, type ThemeMode } from '../theme';
import { fieldStyle } from '../ui/field.css';
import { themeControl, themeError } from './ThemeControl.css';

/** The appearance setting of this browser, shared by the Desktop screens. */
export function useThemeSetting() {
  const [theme, setTheme] = useState(loadThemeMode);
  const [themeError, setThemeError] = useState('');
  const changeTheme = (next: SelectableThemeMode) => {
    setTheme(next);
    applyThemeMode(next);
    try {
      persistThemeMode(next);
      setThemeError('');
    } catch {
      setThemeError('外観設定をこのブラウザーへ保存できませんでした。');
    }
  };
  return { theme, themeError, changeTheme };
}

export function ThemeControl({
  mode,
  onChange,
  error,
  placement = 'inline',
}: {
  mode: ThemeMode;
  onChange: (mode: SelectableThemeMode) => void;
  error?: string;
  placement?: 'inline' | 'header';
}) {
  return (
    <label className={themeControl({ placement })}>
      <span>外観</span>
      <select
        className={fieldStyle({ control: 'select', density: placement === 'header' ? 'dense' : 'regular' })}
        data-ux-control="DISPLAY-01.A"
        aria-label="外観"
        value={mode}
        onChange={event => {
          const next = event.currentTarget.value;
          if (next === 'light' || next === 'dark') onChange(next);
        }}
      >
        <option value="light">明るい表示</option>
        <option value="dark">暗い表示</option>
        {mode === 'paper' && (
          <option value="paper" disabled>
            旧「紙」：明るい表示へ統合
          </option>
        )}
      </select>
      {error ? (
        <span className={themeError} role="alert">
          {error}
        </span>
      ) : null}
    </label>
  );
}
