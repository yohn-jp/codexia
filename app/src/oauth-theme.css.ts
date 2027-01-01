import { createGlobalTheme, createGlobalThemeContract, globalStyle } from '@vanilla-extract/css';
import { themeTokens } from './theme-tokens';

const oauthTokenNames = [
  'accent',
  'accentStrong',
  'buttonForeground',
  'focusRing',
  'focusShadow',
  'ink',
  'inputBorder',
  'line',
  'manuscriptSans',
  'muted',
  'pageBg',
  'paper',
  'surfaceHover',
] as const satisfies readonly (keyof typeof themeTokens)[];

type OAuthTokenName = (typeof oauthTokenNames)[number];
type OAuthThemeTokens = Pick<typeof themeTokens, OAuthTokenName>;

const contract = Object.fromEntries(oauthTokenNames.map(name => [name, null])) as {
  [Key in OAuthTokenName]: null;
};
export const oauthThemeVars = createGlobalThemeContract(contract, (_value, path) => {
  const name = path
    .join('-')
    .replace(/([a-z0-9])([A-Z])/gu, '$1-$2')
    .toLowerCase();
  return `--${name}`;
});

function oauthTokens(): OAuthThemeTokens {
  return Object.fromEntries(oauthTokenNames.map(name => [name, themeTokens[name]])) as OAuthThemeTokens;
}

createGlobalTheme(':root', oauthThemeVars, oauthTokens());

globalStyle(':root', { colorScheme: 'light' });
globalStyle(':root[data-zp-theme="dark"]', { colorScheme: 'dark' });
