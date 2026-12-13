/**
 * Callers talk to the operator through `ui`, which is the full terminal presentation on a TTY and a bare `{ notice }`
 * writer otherwise. These wrappers give every caller one call that works for both, so no caller branches on the mode.
 */

/** A titled block of related lines: a Clack note on a terminal, plain lines (title first) elsewhere. */
export function showNote(ui, title, lines) {
  if (typeof ui.note === 'function') ui.note(title, lines);
  else {
    ui.notice(title);
    for (const line of lines) ui.notice(`  ${line}`);
  }
}

/**
 * Runs one observation or preparation step with a visible progress line. The step itself decides success: the label is
 * shown as done only after `fn` resolves and as failed when it throws (the error is rethrown unchanged). `fn` must not
 * prompt, and no progress percentage is ever invented.
 */
export async function runTask(ui, label, fn) {
  if (typeof ui.task === 'function') return ui.task(label, fn);
  ui.notice(`… ${label}`);
  try {
    const value = await fn();
    ui.notice(`✓ ${label}`);
    return value;
  } catch (error) {
    ui.notice(`✗ ${label}`);
    throw error;
  }
}

/** Lines under one heading as a single block (`ui.lines` on a terminal, one notice per line otherwise). */
export function showLines(ui, lines) {
  if (typeof ui.lines === 'function') ui.lines(lines);
  else for (const line of lines) ui.notice(line);
}
