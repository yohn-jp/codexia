// The product fonts are optional presentation assets. Never delay authoring or sign-in on this request.
export function loadProductWebFonts(): void {
  if (document.querySelector('link[data-codexia-web-fonts]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = 'https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@400..700&family=Noto+Serif+JP:wght@400..700&display=swap';
  link.referrerPolicy = 'no-referrer';
  link.dataset.codexiaWebFonts = '';
  document.head.append(link);
}
