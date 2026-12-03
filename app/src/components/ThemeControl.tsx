import type { ThemeMode } from '../theme';
import { themeControl, themeError, themeSelect } from './ThemeControl.css';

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
        className={themeSelect({ placement })}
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
