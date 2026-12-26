"""Check install.sh without changing this machine.

deploy/tests/fresh-machine.sh runs the real installation on a bare system.
"""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = (ROOT / 'install.sh').read_text()
COMMAND = 'curl -fsSL https://raw.githubusercontent.com/ChokunPlayZ/Minecraft-Container-Manager/main/install.sh | bash'


class InstallerTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='mcm-install-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)

    def bash(self, script, *args, **env):
        return subprocess.run(['bash', '-s', '--', *args], input=script, text=True, capture_output=True,
                              env={**os.environ, **env}, timeout=30)

    def call(self, code):
        """Run code with the installer's functions loaded but main not started."""
        functions, main = SCRIPT.rsplit('main "$@"', 1)
        self.assertEqual(main, '\n')
        result = self.bash(functions + code)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout

    def stub(self, name, body):
        path = self.root / name
        path.write_text('#!/bin/sh\n' + body)
        path.chmod(0o755)

    def test_truncated_download_does_nothing(self):
        lines = SCRIPT.splitlines(keepends=True)
        for end in range(1, len(lines), 9):
            self.assertEqual(self.bash(''.join(lines[:end])).stdout, '', f'cut after line {end}')

    def test_rejects_invalid_options_before_doing_anything(self):
        for args in (['--port', '80'], ['--port', '70000'], ['--port', 'x'], ['--port'], ['--runtime', 'lxc'], ['--panel', 'vm'], ['--panel'],
                     ['--user', 'root'], ['--user', 'a;b'], ['--data-dir', 'relative'],
                     ['--yes', '--custom'], ['--nope']):
            with self.subTest(args=args):
                result = self.bash(SCRIPT, *args)
                self.assertEqual(result.returncode, 1)
                self.assertIn('Error:', result.stderr)
                self.assertEqual(result.stdout, '')

    def test_explains_unsupported_systems(self):
        self.stub('uname', 'echo Darwin\n')
        result = self.bash(SCRIPT, '--yes', PATH=str(self.root) + os.pathsep + os.environ['PATH'])
        self.assertEqual(result.returncode, 1)
        self.assertIn('needs Linux', result.stderr)

    def test_subordinate_ids_never_overlap_existing_ranges(self):
        subuid, subgid = self.root / 'subuid', self.root / 'subgid'
        self.assertEqual(self.call(f"next_subordinate_id '{subuid}' '{subgid}'"), '100000\n')
        subuid.write_text('one:100000:65536\ntwo:300000:65536\n')
        subgid.write_text('one:100000:65536\nthree:400000:10\n')
        self.assertEqual(self.call(f"next_subordinate_id '{subuid}' '{subgid}'"), '400010\n')

    def test_podman_version_requirement(self):
        for version, supported in (('podman version 4.3.1', True), ('5.0.0', True), ('10.1', True),
                                   ('3.4.4+ds1-1ubuntu1', False), ('4.2.0', False), ('(none)', False), ('', False)):
            with self.subTest(version=version):
                output = self.call(f"if version_at_least '{version}' 4 3; then echo yes; else echo no; fi")
                self.assertEqual(output, 'yes\n' if supported else 'no\n')

    def choices(self, answers, setup=''):
        """Answer the installer's menus on a machine with neither engine installed."""
        (self.root / 'answers').write_text(answers)
        output = self.call(f"""
have() {{ [[ " $INSTALLED " == *" $1 "* ]]; }}
docker() {{ echo "$DOCKER_VERSION"; }}
as_user() {{ "$@"; }}
INSTALLED='' DOCKER_VERSION='Docker version 28.0'
config_dir() {{ echo '{self.root}/config'; }}
INTERACTIVE=true PACKAGE_MANAGER=apt-get
{setup}
exec 3<'{self.root}/answers'
choose_engine; choose_panel; find_missing_packages
echo "RESULT engine=$ENGINE panel=$PANEL setup=$DOCKER_SETUP packages=${{PACKAGES[*]}}"
""")
        return output, output.split('RESULT ')[1]

    def test_asks_which_engine_and_where_the_panel_runs(self):
        output, result = self.choices('\n\n')
        self.assertIn('engine=podman panel=host setup=false', result)
        self.assertRegex(result, r'\bpodman uidmap\b')
        output, result = self.choices('3\nx\n2\n2\n')
        self.assertEqual(output.count('Enter a number from 1 to 2.'), 2)
        self.assertIn('engine=docker panel=container setup=true', result)
        self.assertIn('docker.io', result)
        self.assertNotIn('podman', result)

    def test_suggests_docker_only_when_it_already_works_alone(self):
        self.assertIn('engine=docker', self.choices('\n\n', "INSTALLED=docker")[1])
        self.assertIn('setup=false', self.choices('\n\n', "INSTALLED=docker")[1])
        self.assertIn('engine=podman', self.choices('\n\n', "INSTALLED='docker podman'")[1])

    def test_docker_on_fedora_uses_current_iptables(self):
        setup = 'ENGINE=docker PANEL=host PACKAGE_MANAGER=dnf'
        self.assertIn('moby-engine docker-cli iptables-nft', self.choices('', setup)[1])
        self.assertNotIn('iptables', self.choices('', setup + ' INSTALLED=iptables')[1])

    def test_flags_and_saved_settings_skip_the_questions(self):
        output, result = self.choices('', 'ENGINE=docker PANEL=container')
        self.assertIn('engine=docker panel=container', result)
        self.assertNotIn('Choose', output)
        output, result = self.choices('', 'INTERACTIVE=false')
        self.assertIn('engine=podman panel= ', result)
        config = self.root / 'config'
        config.mkdir()
        (config / 'mcm.env').write_text('MCM_CONTAINER_RUNTIME=docker\nMCM_PANEL_MODE=container\n')
        (config / 'install.conf').touch()
        output, result = self.choices('')
        # mcmctl keeps the saved panel choice when no flag is passed.
        self.assertIn('engine=docker panel= ', result)
        self.assertNotIn('Choose', output)

    def test_refuses_podman_pretending_to_be_docker(self):
        output = self.call("docker() { echo 'podman version 5.0'; }; docker_ready() { true; }; config_dir() { echo /nonexistent; }\n"
                           "ENGINE=docker; (choose_engine) 2>&1 || true")
        self.assertIn('stand-in for Podman', output)

    def test_system_command_runs_for_owner_and_guides_others(self):
        command = self.root / 'mcmctl'
        command.write_text(self.call("TARGET_USER=owner; command_script"))
        home = self.root / 'home'
        (home / '.local/bin').mkdir(parents=True)
        self.stub('id', 'case "$1" in -un) echo "$TEST_USER" ;; *) echo 1000 ;; esac\n')

        def run(user):
            return subprocess.run(['sh', str(command), 'status', 'a b'], text=True, capture_output=True,
                                  env={**os.environ, 'HOME': str(home), 'TEST_USER': user,
                                       'PATH': str(self.root) + os.pathsep + os.environ['PATH']})
        self.assertIn('not installed for owner', run('owner').stderr)
        self.assertIn('sudo mcmctl status', run('visitor').stderr)
        installed = home / '.local/bin/mcmctl'
        installed.write_text('#!/bin/sh\nprintf "<%s>" "$@"\n')
        installed.chmod(0o755)
        self.assertEqual(run('owner').stdout, '<status><a b>')

    def test_documented_command_matches_the_script(self):
        for name in ('README.md', 'docs/operations.md', 'install.sh'):
            self.assertIn(COMMAND, (ROOT / name).read_text(), name)


if __name__ == '__main__':
    unittest.main()
