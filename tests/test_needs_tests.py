"""A mistake in needs_tests.py would skip tests without anyone noticing, so it is tested too."""
import importlib.util
import pathlib
import unittest

path = pathlib.Path(__file__).parent.parent / '.github' / 'scripts' / 'needs_tests.py'
spec = importlib.util.spec_from_file_location('needs_tests', path)
needs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(needs)

TREE = '\n'.join('100644 blob %040d\t%s' % (i, p) for i, p in enumerate(
    ['README.md', 'button/button.js', 'helper/helper.py', 'helper/helper.cs', 'dist/setup.sh', 'dist/YT Download.cmd', 'tests/start.mjs', '.github/workflows/ci.yml', 'tests/panel.test.mjs']))
PUSH = {'GITHUB_EVENT_NAME': 'push', 'GITHUB_RUN_ATTEMPT': '1'}


def changed(file):
    return '\n'.join(line.replace('blob 0', 'blob f') if line.endswith('\t' + file) else line for line in TREE.splitlines())


def rerun(file):
    """The groups that run after this file changed, when everything passed before."""
    before = {needs.marker(g, TREE) for g in needs.GROUPS}
    out, _ = needs.decide(PUSH, changed(file), lambda name: name in before)
    return [g for g in needs.GROUPS if out[g] == 'true']


class NeedsTests(unittest.TestCase):
    def test_same_files_skip(self):
        self.assertEqual(rerun('nothing'), [])

    def test_documentation_skips(self):
        self.assertEqual(rerun('README.md'), [])

    def test_only_what_changed_runs(self):
        self.assertEqual(rerun('tests/panel.test.mjs'), ['panel'])
        self.assertEqual(rerun('helper/helper.py'), ['helper', 'setup', 'mac'])
        self.assertEqual(rerun('dist/setup.sh'), ['setup', 'mac'])

    def test_windows_changes_do_not_wait_for_a_mac(self):
        self.assertEqual(rerun('helper/helper.cs'), ['helper', 'setup'])
        self.assertEqual(rerun('dist/YT Download.cmd'), ['setup'])

    def test_button_and_shared_files_run_everything(self):
        for file in ('button/button.js', 'tests/start.mjs', '.github/workflows/ci.yml'):
            self.assertEqual(rerun(file), list(needs.GROUPS), file)

    def test_by_hand_again_or_weekly_never_skips(self):
        for env in ({'GITHUB_EVENT_NAME': 'workflow_dispatch', 'GITHUB_RUN_ATTEMPT': '1'}, {'GITHUB_EVENT_NAME': 'schedule', 'GITHUB_RUN_ATTEMPT': '1'}, {'GITHUB_EVENT_NAME': 'push', 'GITHUB_RUN_ATTEMPT': '2'}):
            out, _ = needs.decide(env, TREE, lambda name: True)
            self.assertTrue(all(out[g] == 'true' for g in needs.GROUPS), env)

    def test_a_failing_check_runs_the_tests(self):
        def broken(name):
            raise OSError('no network')
        out, _ = needs.decide(PUSH, TREE, broken)
        self.assertTrue(all(out[g] == 'true' for g in needs.GROUPS))

    def test_markers_from_forks_and_expired_ones_do_not_count(self):
        import json
        import os
        os.environ['GITHUB_REPOSITORY'] = 'a/b'
        answer = {'artifacts': [{'expired': False, 'workflow_run': {'repository_id': 1, 'head_repository_id': 2}}, {'expired': True, 'workflow_run': {'repository_id': 1, 'head_repository_id': 1}}]}
        real, needs.run = needs.run, lambda *a: json.dumps(answer)
        try:
            self.assertFalse(needs.already_passed('x'))
            answer['artifacts'].append({'expired': False, 'workflow_run': {'repository_id': 1, 'head_repository_id': 1}})
            self.assertTrue(needs.already_passed('x'))
        finally:
            needs.run = real

    def test_every_path_in_the_groups_exists(self):
        root = path.parent.parent.parent
        for p in needs.ALWAYS + [p for g in needs.GROUPS.values() for p in g]:
            self.assertTrue((root / p).exists(), p)


if __name__ == '__main__':
    unittest.main()
