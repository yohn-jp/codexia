"""Bounded CI-only Ansible task wall-time report (no task result data)."""

from collections import defaultdict
from time import monotonic

from ansible.plugins.callback import CallbackBase

DOCUMENTATION = """
name: codexia_profile
type: aggregate
short_description: Report all task wall-time categories and the slowest tasks without task results
"""

# Only fixed, non-sensitive module categories are printed. No task arguments,
# results, environment, paths, credentials, or dynamically derived names.
CATEGORIES = frozenset({
    "apt", "assert", "command", "copy", "file", "include_tasks",
    "package_facts", "script", "set_fact", "setup", "shell", "slurp",
    "stat", "systemd_service",
})


class CallbackModule(CallbackBase):
    CALLBACK_VERSION = 2.0
    CALLBACK_TYPE = "aggregate"
    CALLBACK_NAME = "codexia_profile"
    CALLBACK_NEEDS_ENABLED = True

    def __init__(self):
        super().__init__()
        self.current_name = None
        self.current_category = None
        self.started = None
        self.timings = []

    def _finish(self):
        if self.started is not None:
            self.timings.append((
                round((monotonic() - self.started) * 1000),
                self.current_name,
                self.current_category,
            ))
            self.started = None

    def _start(self, task):
        self._finish()
        # Task names come from the checked-in playbook. Never inspect module
        # arguments, results, no_log payloads, or environment variables.
        self.current_name = task.get_name()[:120]
        action = str(task.action).removeprefix("ansible.builtin.")
        self.current_category = action if action in CATEGORIES else "other"
        self.started = monotonic()

    def v2_playbook_on_task_start(self, task, is_conditional):
        self._start(task)

    def v2_playbook_on_handler_task_start(self, task):
        self._start(task)

    def v2_playbook_on_stats(self, stats):
        self._finish()
        top = sorted(self.timings, reverse=True)[:20]
        for milliseconds, name, _ in top:
            self._display.display(f"CODEXIA_ANSIBLE_TASK_TIME duration_ms={milliseconds} task={name}")

        total_ms = sum(milliseconds for milliseconds, _, _ in self.timings)
        top_ms = sum(milliseconds for milliseconds, _, _ in top)
        self._display.display(
            f"CODEXIA_ANSIBLE_SUMMARY task_count={len(self.timings)} "
            f"duration_ms={total_ms} top20_duration_ms={top_ms} "
            f"tail_duration_ms={total_ms - top_ms}"
        )
        categories = defaultdict(lambda: [0, 0])
        for milliseconds, _, category in self.timings:
            categories[category][0] += 1
            categories[category][1] += milliseconds
        for category in sorted(categories):
            count, duration_ms = categories[category]
            self._display.display(
                f"CODEXIA_ANSIBLE_CATEGORY_TIME category={category} "
                f"task_count={count} duration_ms={duration_ms}"
            )
