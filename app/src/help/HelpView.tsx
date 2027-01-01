import type { ReactNode } from 'react';
import {
  type ApplicationResource,
  driveSyncPath,
  helpPath,
  LIBRARY_CREATE_PATH,
  LIBRARY_PATH,
  parseApplicationLocation,
} from '../application/navigation';
import { useCanCreateWork, useSessionPrincipal } from '../session-access';
import { DesktopLink } from '../ui/DesktopLink';
import * as page from '../ui/desktop-page.css';
import { type HelpArticle, helpArticles } from './articles';
import { article as articleStyle, link, list, summary } from './help.css';

function ArticleLinks({
  articles,
  navigate,
  context,
}: {
  articles: readonly HelpArticle[];
  navigate: (path: string) => void;
  context: ApplicationResource | null;
}) {
  return (
    <ul className={list}>
      {articles.map(item => (
        <li key={item.slug}>
          <DesktopLink className={link} href={helpPath(item.slug, context)} onNavigate={navigate}>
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
  featureActions,
}: {
  article: string | null;
  navigate: (path: string) => void;
  returnPath: string | null;
  featureActions?: { externalAi?: ReactNode; googleConnection?: ReactNode; backups?: ReactNode };
}) {
  const article = helpArticles.find(item => item.slug === slug);
  const context = returnPath ? (parseApplicationLocation(returnPath)?.resource ?? null) : null;
  const principal = useSessionPrincipal();
  const canCreateWork = useCanCreateWork();
  const owner = principal?.role === 'owner';
  const member = principal?.role === 'member';
  const canReturn = Boolean(
    context?.projectId && (owner || (member && principal.projects.some(project => project.projectId === context.projectId))),
  );
  const workReturn = canReturn ? returnPath : null;
  const screens = (
    <p>
      <DesktopLink className={link} href={workReturn ?? LIBRARY_PATH} onNavigate={navigate}>
        {workReturn === null ? 'マイライブラリを開く' : '原稿へ戻る'}
      </DesktopLink>
    </p>
  );
  if (slug !== null && article === undefined)
    return (
      <>
        <h1 className={page.title}>記事が見つかりません</h1>
        <p>
          <DesktopLink className={link} href={helpPath(undefined, context)} onNavigate={navigate}>
            利用ガイドの目次へ
          </DesktopLink>
        </p>
        {screens}
      </>
    );
  if (article === undefined)
    return (
      <>
        <h1 className={page.title}>利用ガイド</h1>
        <ArticleLinks articles={helpArticles} navigate={navigate} context={context} />
        {screens}
      </>
    );
  return (
    <article className={articleStyle}>
      <p>
        <DesktopLink className={link} href={helpPath(undefined, context)} onNavigate={navigate}>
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
      {article.slug === 'first-work' && canCreateWork && (
        <p>
          <DesktopLink className={link} href={LIBRARY_CREATE_PATH} onNavigate={navigate}>
            作品を作成する
          </DesktopLink>
        </p>
      )}
      {article.slug === 'external-and-local-ai' && featureActions?.externalAi}
      {article.slug === 'drive-sync' && owner && (
        <div>
          {featureActions?.googleConnection}
          <p>
            <DesktopLink
              className={link}
              href={context?.projectId ? driveSyncPath(context.projectId, context.sceneId) : LIBRARY_PATH}
              onNavigate={navigate}
            >
              {context?.projectId ? 'この作品の公開設定を開く' : '公開する作品を選ぶ'}
            </DesktopLink>
          </p>
        </div>
      )}
      {article.slug === 'save-and-recovery' && owner && featureActions?.backups}
      <nav aria-label="関連する記事">
        <h2>関連する記事</h2>
        <ArticleLinks articles={helpArticles.filter(item => article.related.includes(item.slug))} navigate={navigate} context={context} />
      </nav>
      {screens}
    </article>
  );
}
