"""Behavioral proof for bounded, all-task Ansible timing summaries."""

import unittest
from unittest.mock import patch

from callback_plugins.codexia_profile import CallbackModule


class Task:
    def __init__(self, name, action):
        self.name = name
        self.action = action

    def get_name(self):
        return self.name


class ProfileCallbackTests(unittest.TestCase):
    def test_reports_every_task_without_exposing_module_arguments(self):
        callback = CallbackModule()
        messages = []
        # The unknown action and task names may contain sensitive text.
        # The category report must never inherit that untrusted value.
        with patch.object(callback._display, "display", side_effect=messages.append):
            with patch("callback_plugins.codexia_profile.monotonic",
                       side_effect=[1.0, 1.25, 1.25, 1.50]):
                callback.v2_playbook_on_task_start(Task("safe read", "ansible.builtin.command"), False)
                callback.v2_playbook_on_task_start(Task("secret-token", "private.collection.secret"), False)
                callback.v2_playbook_on_stats(None)

        self.assertIn(
            "CODEXIA_ANSIBLE_SUMMARY task_count=2 duration_ms=500 "
            "top20_duration_ms=500 tail_duration_ms=0", messages)
        self.assertIn(
            "CODEXIA_ANSIBLE_CATEGORY_TIME category=command task_count=1 duration_ms=250",
            messages)
        self.assertIn(
            "CODEXIA_ANSIBLE_CATEGORY_TIME category=other task_count=1 duration_ms=250",
            messages)
        summary_lines = [line for line in messages if not line.startswith("CODEXIA_ANSIBLE_TASK_TIME ")]
        self.assertTrue(all("secret-token" not in line and "private.collection.secret" not in line
                            for line in summary_lines))

    def test_more_than_twenty_tasks_are_included_in_summary_and_tail(self):
        callback = CallbackModule()
        messages = []
        # Use a deterministic monotonic progression so all wall times are 100 ms.
        with patch.object(callback._display, "display", side_effect=messages.append):
            with patch("callback_plugins.codexia_profile.monotonic",
                       side_effect=[0.0] + [value for i in range(1, 22) for value in (i / 10, i / 10)] + [2.2]):
                for i in range(22):
                    callback.v2_playbook_on_task_start(Task(f"task {i}", "ansible.builtin.assert"), False)
                callback.v2_playbook_on_stats(None)
        self.assertEqual(
            len([line for line in messages if line.startswith("CODEXIA_ANSIBLE_TASK_TIME ")]), 20)
        self.assertIn(
            "CODEXIA_ANSIBLE_SUMMARY task_count=22 duration_ms=2200 "
            "top20_duration_ms=2000 tail_duration_ms=200", messages)


if __name__ == "__main__":
    unittest.main()
