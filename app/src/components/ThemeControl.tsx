import { useState } from 'react';
import { applyThemeMode, loadThemeMode, persistThemeMode, type ThemeMode } from '../theme';
import { fieldStyle } from '../ui/field.css';
import { themeControl, themeError } from './ThemeControl.css';

/** The appearance setting of this browser, shared by the Desktop screens. */
export function useThemeSetting() {
  const [theme, setTheme] = useState(loadThemeMode);
  const [themeError, setThemeError] = useState('');
  const changeTheme = (next: ThemeMode) => {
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
  onChange: (mode: ThemeMode) => void;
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
        onChange={event => onChange(event.currentTarget.value as ThemeMode)}
      >
        <option value="light">ライト</option>
        <option value="dark">ダーク</option>
        <option value="paper">紙</option>
      </select>
      {error ? (
        <span className={themeError} role="alert">
          {error}
        </span>
      ) : null}
    </label>
  );
}
