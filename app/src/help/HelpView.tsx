import { helpPath, LIBRARY_PATH } from '../application/navigation';
import { DesktopLink } from '../shells/desktop/DesktopLink';
import * as page from '../shells/desktop/DesktopPage.css';
import { type HelpArticle, helpArticles } from './articles';
import { article as articleStyle, list, summary } from './help.css';

function ArticleLinks({ articles, navigate }: { articles: readonly HelpArticle[]; navigate: (path: string) => void }) {
  return (
    <ul className={list}>
      {articles.map(item => (
        <li key={item.slug}>
          <DesktopLink href={helpPath(item.slug)} onNavigate={navigate}>
            {item.title}
          </DesktopLink>
          <p className={summary}>{item.summary}</p>
        </li>
      ))}
    </ul>
  );
}

export function HelpView({
  article: slug,
  navigate,
  returnPath,
}: {
  article: string | null;
  navigate: (path: string) => void;
  returnPath: string | null;
}) {
  const article = helpArticles.find(item => item.slug === slug);
  const screens = (
    <p>
      <DesktopLink href={returnPath ?? LIBRARY_PATH} onNavigate={navigate}>
        {returnPath === null ? 'マイライブラリを開く' : '原稿へ戻る'}
      </DesktopLink>
    </p>
  );
  if (slug !== null && article === undefined)
    return (
      <>
        <h1 className={page.title}>記事が見つかりません</h1>
        <p>
          <DesktopLink href={helpPath()} onNavigate={navigate}>
            利用ガイドの目次へ
          </DesktopLink>
        </p>
      </>
    );
  if (article === undefined)
    return (
      <>
        <h1 className={page.title}>利用ガイド</h1>
        <ArticleLinks articles={helpArticles} navigate={navigate} />
        {screens}
      </>
    );
  return (
    <article className={articleStyle}>
      <p>
        <DesktopLink href={helpPath()} onNavigate={navigate}>
          利用ガイドの目次
        </DesktopLink>
      </p>
      <h1 className={page.title}>{article.title}</h1>
      {article.sections.map(section => (
        <section key={section.heading}>
          <h2>{section.heading}</h2>
          {section.body.map(paragraph => (
            <p key={paragraph}>{paragraph}</p>
          ))}
        </section>
      ))}
      <nav aria-label="関連する記事">
        <h2>関連する記事</h2>
        <ArticleLinks articles={helpArticles.filter(item => article.related.includes(item.slug))} navigate={navigate} />
      </nav>
      {screens}
    </article>
  );
}
