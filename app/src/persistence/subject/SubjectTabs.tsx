import type { KeyboardEvent, ReactNode } from 'react';
import { SUBJECT_TABS, type SubjectTab } from './subject';
import * as styles from './subject.css';

/** The four faces of a subject. Arrow keys, Home and End move between them. */
export function SubjectTabs({
  idPrefix,
  tab,
  onTab,
  children,
}: {
  idPrefix: string;
  tab: SubjectTab;
  onTab: (tab: SubjectTab) => void;
  children: ReactNode;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    const index = SUBJECT_TABS.findIndex(item => item.id === tab);
    const count = SUBJECT_TABS.length;
    const next =
      event.key === 'ArrowRight'
        ? (index + 1) % count
        : event.key === 'ArrowLeft'
          ? (index + count - 1) % count
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? count - 1
              : -1;
    const target = SUBJECT_TABS[next];
    if (!target) return;
    event.preventDefault();
    onTab(target.id);
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };
  return (
    <>
      <div className={styles.tabs} role="tablist" aria-label="対象の情報">
        {SUBJECT_TABS.map(item => (
          <button
            key={item.id}
            id={`${idPrefix}-subject-tab-${item.id}`}
            type="button"
            role="tab"
            className={styles.tab}
            aria-selected={item.id === tab}
            aria-controls={`${idPrefix}-subject-panel`}
            tabIndex={item.id === tab ? 0 : -1}
            onClick={() => onTab(item.id)}
            onKeyDown={onKeyDown}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div id={`${idPrefix}-subject-panel`} role="tabpanel" aria-labelledby={`${idPrefix}-subject-tab-${tab}`}>
        {children}
      </div>
    </>
  );
}
