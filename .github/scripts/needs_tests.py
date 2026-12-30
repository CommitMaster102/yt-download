"""Decide which tests this run has to do.

Every group of tests depends on a few files. When a group passes, the run leaves a marker: an artifact named
after a hash of exactly those files. If a later run finds that marker, the group is skipped. So a README change
runs almost nothing, and merging a pull request does not repeat what the pull request already tested.

Runs started by hand, run again, or started by the weekly schedule never skip. Neither does a check that fails.
Only the standard library is used, because this runs before anything is installed.
"""
import hashlib
import json
import os
import subprocess

ALWAYS = ['.github/workflows/ci.yml', '.github/scripts', 'tests/start.mjs']
GROUPS = {
    'panel': ['button', 'tests/browser.mjs', 'tests/panel.test.mjs', 'tests/page.test.mjs', 'package.json', 'package-lock.json'],
    'helper': ['helper', 'button', 'tests/helper.test.mjs', 'tests/fake'],
    'setup': ['helper', 'button', 'setup', 'setup.cmd', 'setup.sh', 'build.cmd', 'build.sh', '.gitattributes', 'tests/package.mjs', 'tests/engine.mjs', 'tests/real.test.mjs', 'tests/window.ps1', 'tests/setup.test.mjs', 'tests/remove.test.mjs'],
    'mac': ['helper/helper.py', 'button', 'setup.sh', 'build.sh', 'tests/package.mjs', 'tests/engine.mjs', 'tests/helper.test.mjs', 'tests/fake', 'tests/real.test.mjs', 'tests/setup.test.mjs',
            'tests/remove.test.mjs'],
}


def run(*args):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, timeout=60).stdout.decode('utf-8')


def marker(group, tree):
    """tree: the output of `git ls-tree -r HEAD`, one `mode type hash<TAB>path` for each file."""
    paths = ALWAYS + GROUPS[group]
    wanted = [line for line in tree.splitlines() if any(p == line.split('\t')[1].strip('"') or line.split('\t')[1].strip('"').startswith(p + '/') for p in paths)]
    return 'passed-%s-%s' % (group, hashlib.sha256('\n'.join(sorted(wanted)).encode()).hexdigest()[:32])


def already_passed(name):
    repo = os.environ['GITHUB_REPOSITORY']
    found = json.loads(run('gh', 'api', 'repos/%s/actions/artifacts?name=%s' % (repo, name)))
    # Anyone can open a pull request from a fork, and its run could leave any marker. Trust only runs of this repo's own branches.
    return any(not a['expired'] and a['workflow_run']['head_repository_id'] == a['workflow_run']['repository_id'] for a in found['artifacts'])


def decide(env, tree, passed=already_passed):
    out, notes = {}, []
    forced = env['GITHUB_EVENT_NAME'] not in ('push', 'pull_request') or env['GITHUB_RUN_ATTEMPT'] != '1'
    for group in GROUPS:
        name = marker(group, tree)
        try:
            skip = not forced and passed(name)
        except Exception as e:  # a check that fails must run the tests, not skip them
            skip = False
            notes.append('%s: the check failed (%r)' % (group, e))
        out[group] = 'false' if skip else 'true'
        out[group + '-marker'] = name
        notes.append('%s: %s' % (group, 'these exact files already passed' if skip else 'running'))
    return out, notes


def main():
    out, notes = decide(os.environ, run('git', '-c', 'core.quotePath=false', 'ls-tree', '-r', 'HEAD'))
    print('::notice::' + ', '.join(notes))
    with open(os.environ['GITHUB_OUTPUT'], 'a') as f:
        f.writelines('%s=%s\n' % item for item in out.items())


if __name__ == '__main__':
    main()
