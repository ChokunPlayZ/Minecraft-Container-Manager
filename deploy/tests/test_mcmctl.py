"""Exercise installation and update transactions without a real service manager.

Run: python3 -m unittest discover -s deploy/tests -v
"""
import json
import os
from pathlib import Path
import pty
import select
import shutil
import signal
import socket
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
SYSTEMD_ANALYZE = shutil.which('systemd-analyze')
REAL_GIT = shutil.which('git')
STUB = r'''#!/usr/bin/env python3
import json, os, pathlib, sys
name = pathlib.Path(sys.argv[0]).name
args = sys.argv[1:]
root = pathlib.Path(os.environ['MCM_TEST_ROOT'])
with (root / 'calls').open('a') as log:
    log.write(json.dumps([name, *args]) + '\n')
progress_file = os.environ.get('MCM_UPDATE_PROGRESS_FILE')
if progress_file and pathlib.Path(progress_file).is_file():
    with (root / 'progress-observations').open('a') as log:
        log.write(json.dumps([name, args, pathlib.Path(progress_file).read_text().strip()]) + '\n')
if name == 'uname': print('Linux')
elif name == 'id': print('tester' if '-un' in args else '1000')
elif name == 'flock': pass
elif name == 'loginctl': print('yes')
elif name == 'ip': print('1.1.1.1 via 192.0.2.1 dev eth0 src 192.0.2.10 uid 1000')
elif name in ('podman', 'docker'):
    if args[0] == '--version': print('podman version ' + os.environ.get('MCM_TEST_PODMAN_VERSION', '4.3.1'))
    elif args[0] == 'build':
        if os.environ.get('MCM_TEST_BUILD_FAIL'): sys.exit(1)
        (root / 'built-version').write_text(os.environ.get('MCM_TEST_VERSION', 'one'))
        commit = next((arg.split('=', 1)[1] for arg in args if arg.startswith('MCM_BUILD_COMMIT=')), 'unknown')
        (root / 'built-commit').write_text(os.environ.get('MCM_TEST_BUILD_COMMIT', commit))
    elif args[0] == 'info': print(os.environ.get('MCM_TEST_DOCKER_INFO', ''))
    elif args[0] == 'create': print('build-container')
    elif args[0] == 'inspect' and os.environ.get('MCM_TEST_PANEL_CONTAINER'): print('true')
    elif args[0] == 'cp':
        if os.environ.get('MCM_TEST_COPY_FAIL'): sys.exit(1)
        pathlib.Path(args[-1]).write_text('#!/bin/sh\n# version: ' + (root / 'built-version').read_text() + '\n' + "if [ \"$1\" = --version ]; then echo '" + json.dumps({'commit': (root / 'built-commit').read_text()}) + "'; fi\n")
    elif args[:2] == ['image', 'inspect']:
        sys.exit(0 if (root / 'runtime-image').exists() else 1)
    elif args[0] == 'pull': (root / 'runtime-image').touch()
elif name == 'systemctl':
    cmd = args[1]
    active = root / 'active'
    if cmd == 'is-active': sys.exit(0 if active.exists() else 3)
    # Real systemd refuses this for a unit it has not loaded, as on a new machine.
    if cmd == 'reset-failed': sys.exit(1)
    if cmd == 'stop' or (cmd == 'disable' and '--now' in args): active.unlink(missing_ok=True)
    if cmd in ('start', 'restart'):
        binary = pathlib.Path(os.environ['MCM_BIN_DIR']) / 'mcm'
        config = pathlib.Path(os.environ['XDG_CONFIG_HOME']) / 'mcm/mcm.env'
        unit = pathlib.Path(os.environ['XDG_CONFIG_HOME']) / 'systemd/user/mcm.service'
        for line in unit.read_text().splitlines():
            if line.startswith(('EnvironmentFile=', 'WorkingDirectory=')):
                if not line.split('=', 1)[1].startswith('/'):
                    print('Path directive is not absolute: ' + line, file=sys.stderr)
                    sys.exit(1)
        if not config.exists() or not binary.exists(): sys.exit(1)
        if os.environ.get('MCM_TEST_FAIL_VERSION') and os.environ['MCM_TEST_FAIL_VERSION'] in binary.read_text():
            # Model migrations performed before the new app fails to start.
            if os.environ.get('MCM_TEST_DATABASE'):
                pathlib.Path(os.environ['MCM_TEST_DATABASE']).write_text('new schema')
            sys.exit(1)
        active.touch()
elif name == 'curl':
    if os.environ.get('MCM_TEST_HTTP_ONLY_VERSION'):
        binary = pathlib.Path(os.environ['MCM_BIN_DIR']) / 'mcm'
        if os.environ['MCM_TEST_HTTP_ONLY_VERSION'] in binary.read_text() and any(arg.startswith('https://') for arg in args):
            sys.exit(35)
    if os.environ.get('MCM_TEST_UNREADY_VERSION'):
        binary = pathlib.Path(os.environ['MCM_BIN_DIR']) / 'mcm'
        if os.environ['MCM_TEST_UNREADY_VERSION'] in binary.read_text(): sys.exit(22)
    sys.exit(0 if (root / 'active').exists() and (root / 'runtime-image').exists() else 22)
elif name == 'git':
    if os.environ.get('MCM_TEST_REAL_GIT'):
        os.execv(os.environ['MCM_TEST_REAL_GIT'], [os.environ['MCM_TEST_REAL_GIT'], *args])
    if 'symbolic-ref' in args:
        if os.environ.get('MCM_TEST_DETACHED'): sys.exit(1)
        print('main')
    if 'config' in args:
        if os.environ.get('MCM_TEST_NO_UPSTREAM'): sys.exit(1)
        print('origin' if args[-1].endswith('.remote') else 'refs/heads/main')
    if 'remote' in args and os.environ.get('MCM_TEST_NO_ORIGIN'): sys.exit(2)
    if 'status' in args and os.environ.get('MCM_TEST_STATUS_FAIL'): sys.exit(128)
    if 'status' in args and os.environ.get('MCM_TEST_DIRTY'): print(' M local-file')
    if 'pull' in args and os.environ.get('MCM_TEST_PULL_FAIL'): sys.exit(1)
elif name == 'sleep': pass
elif name == 'journalctl': print('test service journal')
'''


class ManagerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='mcm manager ')
        self.root = Path(self.temp.name).resolve()
        self.source = self.root / 'checkout with spaces'
        self.source.mkdir()
        shutil.copy(ROOT / 'mcmctl', self.source / 'mcmctl')
        shutil.copy(ROOT / 'Dockerfile', self.source / 'Dockerfile')
        shutil.copy(ROOT / 'go.mod', self.source / 'go.mod')
        self.stubbin = self.root / 'stubs'
        self.stubbin.mkdir()
        for name in ('uname', 'id', 'flock', 'loginctl', 'podman', 'docker', 'systemctl', 'curl', 'git', 'sleep', 'journalctl', 'ip', 'pasta'):
            path = self.stubbin / name
            path.write_text(STUB.replace('#!/usr/bin/env python3', '#!' + shutil.which('python3')))
            path.chmod(0o755)
        # The installer edits shell startup files, so keep the real home out of reach.
        self.home = self.root / 'home'
        self.home.mkdir()
        self.env = {
            **os.environ,
            'HOME': str(self.home),
            'SHELL': '/bin/bash',
            'PATH': str(self.stubbin) + os.pathsep + os.environ['PATH'],
            'MCM_TEST_ROOT': str(self.root),
            'MCM_BIN_DIR': str(self.root / 'bin'),
            'XDG_CONFIG_HOME': str(self.root / 'config'),
            'XDG_DATA_HOME': str(self.root / 'data'),
            'XDG_RUNTIME_DIR': str(self.root / 'run'),
        }
        # AF_UNIX paths are length-limited; keep the runtime socket separate.
        self.socket_dir = tempfile.TemporaryDirectory(prefix='mcm-sock-')
        self.env['XDG_RUNTIME_DIR'] = self.socket_dir.name
        socket_path = Path(self.socket_dir.name) / 'podman/podman.sock'
        socket_path.parent.mkdir()
        self.socket = socket.socket(socket.AF_UNIX)
        self.socket.bind(str(socket_path))
        self.config = Path(self.env['XDG_CONFIG_HOME']) / 'mcm/mcm.env'
        self.binary = Path(self.env['MCM_BIN_DIR']) / 'mcm'
        self.unit = Path(self.env['XDG_CONFIG_HOME']) / 'systemd/user/mcm.service'

    def tearDown(self):
        self.socket.close()
        self.socket_dir.cleanup()
        self.temp.cleanup()

    def run_manager(self, *args, ok=True, script=None, cwd=None, input_text=None, **extra_env):
        result = subprocess.run(
            ['bash', str(script or self.source / 'mcmctl'), *args], cwd=cwd,
            env={**self.env, **extra_env}, text=True, capture_output=True,
            input=input_text, timeout=60,
        )
        if ok:
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def calls(self):
        path = self.root / 'calls'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def clear_calls(self):
        (self.root / 'calls').write_text('')

    def wizard_answers(self, *, runtime='', endpoint='', panel='', data='', database='', backups='',
                       address='', ports='', timezone='', rpid='', origins='', name='',
                       tls_mode='', tls_files=(), redirect='', cpu='', memory='', image='',
                       s3=False, s3_values=(), curseforge='', security=False, security_values=(),
                       review='save', restart=None):
        answers = [runtime, endpoint, panel, data, database, backups, address, ports, timezone,
                   rpid, origins, name, tls_mode, *tls_files]
        if tls_mode not in ('proxy', 'http'):
            answers.append(redirect)
        answers += [cpu, memory, image, 'yes' if s3 else 'no', *s3_values,
                    curseforge, 'yes' if security else 'no', *security_values, review]
        if restart is not None:
            answers.append(restart)
        return '\n'.join(answers) + '\n'

    def test_guided_install_edits_configuration_and_completes_all_steps(self):
        data = self.root / 'guided data'
        backups = self.root / 'backup disk/archives'
        result = self.run_manager('install', '--interactive', input_text=self.wizard_answers(
            runtime='docker', data=str(data), backups=str(backups), address='127.0.0.1:9443',
            ports='30000-30100', timezone='Asia/Bangkok', rpid='panel.example.com',
            origins='https://panel.example.com:9443', cpu='2.5', memory='4096',
        ))
        config = self.config.read_text()
        for entry in ('MCM_CONTAINER_RUNTIME=docker', 'MCM_DATA_DIR=' + str(data),
                      'MCM_BACKUP_DIR=' + str(backups), 'MCM_ADDR=127.0.0.1:9443',
                      'MCM_PORT_RANGE=30000-30100', 'TZ=Asia/Bangkok',
                      'MCM_WEB_AUTHN_RPID=panel.example.com',
                      'MCM_WEB_AUTHN_RP_ORIGIN=https://panel.example.com:9443',
                      'MCM_DEFAULT_CPU_LIMIT=2.5', 'MCM_DEFAULT_MEMORY_MB=4096'):
            self.assertIn(entry + '\n', config)
        for step in range(1, 8):
            self.assertIn(f'Step {step}/7', result.stdout)
        self.assertIn('Installation 5/5', result.stdout)
        self.assertTrue((self.root / 'active').exists())
        self.assertTrue(backups.is_dir())
        self.assertFalse(list(self.config.parent.glob('.setup.*')))

    def test_guided_install_flags_supply_defaults(self):
        data = self.root / 'flag data'
        backups = self.root / 'flag backups'
        self.run_manager('install', '--interactive', '--runtime', 'docker', '--data-dir', str(data),
                         '--backup-dir', str(backups), '--port', '9090', input_text=self.wizard_answers())
        config = self.config.read_text()
        self.assertIn('MCM_CONTAINER_RUNTIME=docker\n', config)
        self.assertIn('MCM_DATA_DIR=' + str(data) + '\n', config)
        self.assertIn('MCM_BACKUP_DIR=' + str(backups) + '\n', config)
        self.assertIn('MCM_ADDR=:9090\n', config)

    def test_guided_install_reprompts_invalid_values(self):
        result = self.run_manager('install', '--interactive', input_text=self.wizard_answers(
            runtime='invalid\npodman', endpoint='invalid\n',
            data='relative/path\n', address=':80\n:65536\n:9090', ports='30000-25565\n30000-30100',
            timezone='Mars/Olympus\nUTC', origins='https://example.com/path\nhttps://example.com',
            cpu='-1\n1.5', memory='many\n2048',
        ))
        for message in ('Choose podman or docker.', 'Use a literal absolute path',
                        'ports must be 1024-65535', 'in ascending order',
                        'Use an installed timezone', 'no path or spaces',
                        'non-negative CPU count', 'Enter a whole number'):
            self.assertIn(message, result.stdout)
        self.assertIn('MCM_ADDR=:9090\n', self.config.read_text())

    def test_guided_install_cancel_or_eof_does_not_write_or_start_services(self):
        for answer, ok in ((':cancel\n', True), ('', False),
                           (self.wizard_answers(review='cancel'), True)):
            with self.subTest(answer=answer):
                self.run_manager('install', '--interactive', input_text=answer, ok=ok)
                self.assertFalse(self.config.exists())
                self.assertFalse(self.binary.exists())
                self.assertFalse(any(call[0] == 'systemctl' for call in self.calls()))
                self.assertFalse(list(self.config.parent.glob('.setup.*')))

    def test_guided_install_can_revisit_a_step_before_saving(self):
        answers = self.wizard_answers(review='5') + '3\n8192\n\nsave\n'
        result = self.run_manager('install', '--interactive', input_text=answers)
        self.assertEqual(result.stdout.count('Step 5/7'), 2)
        self.assertIn('MCM_DEFAULT_CPU_LIMIT=3\n', self.config.read_text())
        self.assertIn('MCM_DEFAULT_MEMORY_MB=8192\n', self.config.read_text())

    def test_guided_new_install_can_revisit_and_change_engine_with_socket_default(self):
        answers = self.wizard_answers(review='1') + 'docker\n\n\nsave\n'
        self.run_manager('install', '--interactive', input_text=answers)
        config = self.config.read_text()
        self.assertIn('MCM_CONTAINER_RUNTIME=docker\n', config)
        self.assertIn('MCM_CONTAINER_HOST=unix:///var/run/docker.sock\n', config)

    def test_interrupting_guided_setup_removes_private_draft(self):
        process = subprocess.Popen(
            ['bash', str(self.source / 'mcmctl'), 'install', '--interactive'],
            env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        try:
            output = b''
            while b'Container engine (podman/docker)' not in output:
                ready, _, _ = select.select([process.stdout], [], [], 10)
                self.assertTrue(ready, 'Wizard did not prompt within 10 seconds')
                chunk = os.read(process.stdout.fileno(), 4096)
                self.assertTrue(chunk, output)
                output += chunk
            process.send_signal(signal.SIGINT)
            process.communicate(timeout=10)
            self.assertEqual(process.returncode, 130)
            self.assertFalse(self.config.exists())
            self.assertFalse(list(self.config.parent.glob('.setup.*')))
        finally:
            if process.poll() is None:
                process.kill()
                process.communicate()

    def test_guided_config_preserves_unknown_settings_secret_and_saves_backup(self):
        self.run_manager('install')
        original = self.config.read_text() + '# personal setting\nCUSTOM_SETTING=keep-me\nMCM_SESSION_SECRET=legacy-value-preserved\n'
        self.config.write_text(original)
        secret = next(line.split('=', 1)[1] for line in original.splitlines()
                      if line.startswith('MCM_SESSION_SECRET='))
        self.clear_calls()
        result = self.run_manager('config', '--interactive', input_text=self.wizard_answers(
            address=':9090', curseforge='private-curseforge-key', restart='no'))
        config = self.config.read_text()
        self.assertIn('# personal setting\nCUSTOM_SETTING=keep-me\n', config)
        self.assertIn('MCM_SESSION_SECRET=' + secret + '\n', config)
        self.assertIn('CURSEFORGE_API_KEY=private-curseforge-key\n', config)
        self.assertNotIn(secret, result.stdout + result.stderr)
        self.assertNotIn('private-curseforge-key', result.stdout + result.stderr)
        backup = list((self.config.parent / 'backups').glob('config-*/mcm.env'))
        self.assertEqual(len(backup), 1)
        self.assertEqual(backup[0].read_text(), original)
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        self.assertEqual(backup[0].stat().st_mode & 0o777, 0o600)
        self.assertNotIn(['systemctl', '--user', 'restart', 'mcm.service'], self.calls())
        self.assertFalse(any(call[:2] == ['podman', 'build'] for call in self.calls()))

    def test_guided_config_cancel_leaves_existing_config_and_panel_untouched(self):
        self.run_manager('install')
        original = self.config.read_bytes()
        self.clear_calls()
        self.run_manager('config', '--interactive', input_text=self.wizard_answers(review='cancel'))
        self.assertEqual(self.config.read_bytes(), original)
        self.assertFalse(any(call[0] == 'systemctl' for call in self.calls()))
        self.assertTrue((self.root / 'active').exists())

    def test_guided_config_can_clear_optional_values_and_restart(self):
        self.run_manager('install')
        self.config.write_text(self.config.read_text() + 'CURSEFORGE_API_KEY=old-key\n')
        self.clear_calls()
        result = self.run_manager('config', '--interactive', input_text=self.wizard_answers(
            tls_mode='proxy', curseforge='-', restart='yes'))
        config = self.config.read_text()
        self.assertIn('MCM_HTTP_ONLY=true\n', config)
        self.assertIn('MCM_TLS=true\n', config)
        self.assertIn('CURSEFORGE_API_KEY=\n', config)
        self.assertIn(['systemctl', '--user', 'restart', 'mcm.service'], self.calls())
        self.assertIn('MCM is ready at http://127.0.0.1:8080', result.stdout)
        self.assertTrue(any('http://127.0.0.1:8080/readyz' in call for call in self.calls()))

    def test_guided_install_optional_services_and_security_hide_credentials(self):
        result = self.run_manager('install', '--interactive', input_text=self.wizard_answers(
            s3=True, s3_values=('https://s3.example.com', 'backups', 'us-east-1', 'private-access', 'private-secret'),
            security=True, security_values=('8', '30m', '200', '2m'), curseforge='private-api-key',
        ))
        config = self.config.read_text()
        for entry in ('MCM_S3_ENDPOINT=https://s3.example.com', 'MCM_S3_SECRET_KEY=private-secret',
                      'MCM_LOGIN_MAX_ATTEMPTS=8', 'MCM_LOGIN_LOCKOUT=30m',
                      'MCM_RATE_LIMIT_MAX=200', 'MCM_RATE_LIMIT_WINDOW=2m'):
            self.assertIn(entry + '\n', config)
        for secret in ('private-access', 'private-secret', 'private-api-key'):
            self.assertNotIn(secret, result.stdout + result.stderr)

    def test_guided_custom_tls_validates_paths_and_clears_conflicting_settings(self):
        cert = self.root / 'public.pem'
        key = self.root / 'private.pem'
        cert.touch()
        key.touch()
        result = self.run_manager('install', '--interactive', input_text=self.wizard_answers(
            tls_mode='custom', tls_files=('/does-not-exist\n' + str(cert), str(key)), redirect='yes'))
        config = self.config.read_text()
        self.assertIn('Choose an existing readable PEM file.', result.stdout)
        self.assertIn('MCM_TLS_CERT=' + str(cert) + '\n', config)
        self.assertIn('MCM_TLS_KEY=' + str(key) + '\n', config)
        self.assertIn('MCM_HTTP_ONLY=false\n', config)
        self.assertIn('MCM_TLS_REDIRECT=true\n', config)

    def test_guided_reinstall_build_failure_preserves_saved_settings(self):
        self.run_manager('install')
        original = self.config.read_bytes()
        self.clear_calls()
        self.run_manager('install', '--interactive', input_text=self.wizard_answers(address=':9090'),
                         ok=False, MCM_TEST_BUILD_FAIL='1')
        self.assertEqual(self.config.read_bytes(), original)
        self.assertTrue((self.root / 'active').exists())
        self.assertNotIn(['systemctl', '--user', 'stop', 'mcm.service'], self.calls())

    def test_guided_reinstall_snapshot_uses_previous_database_and_configuration(self):
        self.run_manager('install')
        original = self.config.read_bytes()
        database = self.root / 'data/mcm/mcm.db'
        database.write_text('previous database')
        self.run_manager('install', '--interactive', input_text=self.wizard_answers(data=str(self.root / 'new data')))
        backup = Path((self.config.parent / 'last-backup').read_text().strip())
        self.assertEqual((backup / 'mcm.env').read_bytes(), original)
        self.assertEqual((backup / 'database').read_text(), 'previous database')

    def test_failed_unattended_reinstall_leaves_settings_and_panel_untouched(self):
        self.run_manager('install')
        original = self.config.read_bytes()
        unit = self.unit.read_bytes()
        changes = ('--panel', 'container', '--port', '9090', '--data-dir', str(self.root / 'new data'))
        for failure in ({'MCM_TEST_BUILD_FAIL': '1'}, {'MCM_TEST_COPY_FAIL': '1'}):
            with self.subTest(failure=failure):
                self.clear_calls()
                result = self.run_manager('install', '--non-interactive', *changes, ok=False, **failure)
                self.assertEqual(self.config.read_bytes(), original)
                self.assertEqual(self.unit.read_bytes(), unit)
                self.assertFalse(list(self.config.parent.glob('.setup.*')))
                self.assertNotIn(['systemctl', '--user', 'stop', 'mcm.service'], self.calls())
                self.assertTrue((self.root / 'active').exists())
                self.assertNotIn('No settings were saved', result.stdout + result.stderr)

    def test_failure_after_stopping_the_panel_restarts_it_with_old_settings(self):
        self.run_manager('install')
        original = self.config.read_bytes()
        cp = self.stubbin / 'cp'
        for name, target in (('snapshot', '*/backups/update-*/mcm.env'), ('publish', '*/backups/config-*/mcm.env')):
            with self.subTest(failure=name):
                cp.write_text('#!/bin/sh\nfor last; do :; done\ncase "$last" in ' + target +
                              ') exit 1 ;; esac\nexec "' + shutil.which('cp') + '" "$@"\n')
                cp.chmod(0o755)
                self.clear_calls()
                self.run_manager('install', '--port', '9090', ok=False)
                self.assertEqual(self.config.read_bytes(), original)
                self.assertIn(['systemctl', '--user', 'stop', 'mcm.service'], self.calls())
                self.assertTrue((self.root / 'active').exists())
                self.assertFalse(list(self.config.parent.glob('.setup.*')))

    def test_unattended_reinstall_snapshot_and_rollback_restore_previous_set(self):
        self.run_manager('install')
        original = self.config.read_bytes()
        unit = self.unit.read_bytes()
        database = self.root / 'data/mcm/mcm.db'
        database.write_text('previous database')
        new_data = self.root / 'new data'
        new_data.mkdir()
        (new_data / 'mcm.db').write_text('other database')
        result = self.run_manager('install', '--non-interactive', '--panel', 'container',
                                  '--port', '9090', '--data-dir', str(new_data))
        self.assertNotIn('.setup.', result.stdout + result.stderr + self.unit.read_text())
        self.assertIn('EnvironmentFile=' + str(self.config) + '\n', self.unit.read_text())
        self.assertIn('MCM_ADDR=:9090\n', self.config.read_text())
        self.assertFalse(list(self.config.parent.glob('.setup.*')))
        backup = Path((self.config.parent / 'last-backup').read_text().strip())
        self.assertEqual((backup / 'mcm.env').read_bytes(), original)
        self.assertEqual((backup / 'database').read_text(), 'previous database')
        self.assertEqual((backup / 'database-path').read_text().strip(), str(database))
        database.write_text('changed since the backup')
        self.run_manager('rollback')
        self.assertEqual(self.config.read_bytes(), original)
        self.assertEqual(self.unit.read_bytes(), unit)
        self.assertEqual(database.read_text(), 'previous database')
        self.assertEqual((new_data / 'mcm.db').read_text(), 'other database')

    def test_unchanged_unattended_reinstall_keeps_settings_without_a_backup(self):
        data = str(self.root / 'worlds')
        flags = ('--runtime', 'podman', '--panel', 'host', '--port', '9090', '--data-dir', data)
        self.run_manager('install', *flags)
        self.config.write_text(self.config.read_text() + 'CUSTOM_SETTING=keep-me\n')
        original = self.config.read_bytes()
        result = self.run_manager('install', '--non-interactive', *flags)
        self.assertEqual(self.config.read_bytes(), original)
        self.assertNotIn('Previous settings saved', result.stdout)
        self.assertFalse(list((self.config.parent / 'backups').glob('config-*')))

    def test_failed_fresh_unattended_install_saves_no_settings(self):
        result = self.run_manager('install', '--non-interactive', ok=False, MCM_TEST_BUILD_FAIL='1')
        self.assertFalse(self.config.exists())
        self.assertFalse(list(self.config.parent.glob('.setup.*')))
        self.assertNotIn('.setup.', result.stdout + result.stderr)

    def test_guided_reinstall_refuses_engine_switch(self):
        self.run_manager('install', '--runtime', 'docker')
        result = self.run_manager('install', '--interactive', input_text=self.wizard_answers(runtime='podman\ndocker'))
        self.assertIn('Keep docker for existing containers', result.stdout)
        self.assertIn('MCM_CONTAINER_RUNTIME=docker\n', self.config.read_text())

    def test_config_requires_terminal_or_explicit_mode_and_keeps_editor_escape_hatch(self):
        self.run_manager('install')
        result = self.run_manager('config', ok=False)
        self.assertIn('config --interactive', result.stderr)
        self.run_manager('config', '--editor', EDITOR='true')

    def test_explicit_unattended_install_never_prompts(self):
        result = self.run_manager('install', '--non-interactive', input_text=':cancel\n')
        self.assertTrue(self.config.is_file())
        self.assertNotIn('Step 1/7', result.stdout)

    def test_terminal_install_is_guided_by_default_and_can_be_disabled(self):
        for flags, guided in (([], True), (['--non-interactive'], False)):
            with self.subTest(flags=flags):
                master, slave = pty.openpty()
                process = None
                try:
                    process = subprocess.Popen(
                        ['bash', str(self.source / 'mcmctl'), 'install', *flags],
                        env=self.env, stdin=slave, stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE, text=True,
                    )
                    if guided:
                        os.write(master, b':cancel\n')
                    stdout, stderr = process.communicate(timeout=60)
                    self.assertEqual(process.returncode, 0, stdout + stderr)
                    self.assertEqual('MCM guided setup' in stdout, guided)
                    if guided:
                        self.assertIn('Setup cancelled.', stdout)
                    else:
                        self.assertTrue(self.config.exists())
                finally:
                    if process is not None and process.poll() is None:
                        process.kill()
                        process.communicate()
                    os.close(master)
                    os.close(slave)

    def test_guided_config_keeps_saved_credentials_with_literal_special_characters(self):
        self.run_manager('install')
        credential = 'CURSEFORGE_API_KEY="literal-key-with-\\-escape"\n'
        self.config.write_text(self.config.read_text() + credential)
        result = self.run_manager('config', '--interactive', input_text=self.wizard_answers(restart='no'))
        self.assertIn(credential, self.config.read_text())
        self.assertNotIn('literal-key', result.stdout + result.stderr)

    def test_input_ending_after_config_save_defers_restart(self):
        self.run_manager('install')
        self.clear_calls()
        result = self.run_manager('config', '--interactive', input_text=self.wizard_answers(address=':9090'))
        self.assertIn('MCM_ADDR=:9090\n', self.config.read_text())
        self.assertIn('Settings are saved.', result.stdout)
        self.assertNotIn('No settings were saved', result.stdout + result.stderr)
        self.assertNotIn(['systemctl', '--user', 'restart', 'mcm.service'], self.calls())

    def test_interactive_mode_flags_cannot_conflict(self):
        self.run_manager('install', '--interactive', '--non-interactive', ok=False)
        self.run_manager('install', '--quick', '--non-interactive', ok=False)
        self.assertFalse(self.config.exists())

    def test_quick_install_asks_only_the_essentials(self):
        data = self.root / 'worlds'
        result = self.run_manager('install', '--quick', '--port', '9090', input_text='\n\n\n' + str(data) + '\n\n')
        config = self.config.read_text()
        for entry in ('MCM_CONTAINER_RUNTIME=podman', 'MCM_ADDR=:9090', 'MCM_DATA_DIR=' + str(data)):
            self.assertIn(entry + '\n', config)
        self.assertRegex(config, r'(?m)^TZ=\S+$')
        # Podman 4.3 cannot run pasta, so the question must not appear.
        self.assertNotIn('MCM_PODMAN_PASTA', config)
        self.assertNotIn('Step 1/7', result.stdout)
        self.assertIn('Open https://192.0.2.10:9090', result.stdout)
        self.assertEqual(self.run_manager('url').stdout, 'https://192.0.2.10:9090\n')
        self.assertTrue((self.root / 'active').exists())

    def test_quick_install_offers_real_player_ips_when_podman_supports_them(self):
        for answer, saved in (('', 'true'), ('no', 'false')):
            with self.subTest(answer=answer):
                self.config.unlink(missing_ok=True)
                self.run_manager('install', '--quick', '--port', '9090', MCM_TEST_PODMAN_VERSION='4.9.3',
                                 input_text='\n\n\n\n' + answer + '\n\n')
                self.assertIn(f'MCM_PODMAN_PASTA={saved}\n', self.config.read_text())

    def test_quick_install_reprompts_and_can_open_the_full_wizard(self):
        result = self.run_manager('install', '--quick', '--port', '9090',
                                  input_text='\n\n80\n9443\n\nmore\n' + self.wizard_answers(cpu='2'))
        self.assertIn('Use a port between 1024 and 65535.', result.stdout)
        self.assertIn('Step 7/7', result.stdout)
        self.assertIn('MCM_ADDR=:9443\n', self.config.read_text())
        self.assertIn('MCM_DEFAULT_CPU_LIMIT=2\n', self.config.read_text())

    def test_quick_install_asks_for_the_engine_and_where_the_panel_runs(self):
        result = self.run_manager('install', '--quick', '--port', '9090',
                                  input_text='lxc\ndocker\nvm\ncontainer\n\n\n\n')
        self.assertIn('Choose podman or docker.', result.stdout)
        self.assertIn('Choose host or container.', result.stdout)
        self.assertRegex(result.stdout, r'Panel runs: +in a container')
        for entry in ('MCM_CONTAINER_RUNTIME=docker', 'MCM_PANEL_MODE=container',
                      'MCM_CONTAINER_HOST=unix:///var/run/docker.sock'):
            self.assertIn(entry + '\n', self.config.read_text())

    def test_quick_install_skips_choices_made_by_flags(self):
        result = self.run_manager('install', '--quick', '--runtime', 'docker', '--panel', 'container',
                                  '--port', '9090', input_text='\n\n\n')
        self.assertNotIn('Container engine (podman/docker)', result.stdout)
        self.assertNotIn('Where the panel runs', result.stdout)
        self.assertIn('MCM_PANEL_MODE=container\n', self.config.read_text())

    def run_panel(self, **env):
        """Start the panel as the container-mode service does; return the engine's arguments."""
        self.clear_calls()
        self.run_manager('run-panel', script=Path(self.env['MCM_BIN_DIR']) / 'mcmctl', **env)
        engine_calls = [call for call in self.calls() if call[0] in ('podman', 'docker')]
        self.assertEqual(engine_calls[0][1:], ['rm', '--force', 'mcm-panel'])
        self.assertEqual(engine_calls[1][1], 'run')
        return engine_calls[1]

    def test_container_panel_keeps_host_paths_user_and_network(self):
        backups = self.root / 'backup disk'
        self.run_manager('install', '--panel', 'container', '--backup-dir', str(backups))
        data = str(self.root / 'data/mcm')
        run = self.run_panel()
        self.assertEqual(run[0], 'podman')
        self.assertEqual(run[-2:], ['docker.io/library/alpine:3.20', '/usr/local/bin/mcm'])
        volumes = [run[i + 1] for i, arg in enumerate(run) if arg == '--volume']
        endpoint = self.socket_dir.name + '/podman/podman.sock'
        self.assertEqual(volumes, [f'{self.binary}:/usr/local/bin/mcm:ro', '/etc/localtime:/etc/localtime:ro',
                                   f'{data}:{data}', f'{backups}:{backups}', f'{endpoint}:{endpoint}'])
        for option in (['--network', 'host'], ['--userns', 'keep-id'], ['--name', 'mcm-panel']):
            self.assertEqual(run[run.index(option[0]) + 1], option[1])

    def test_container_panel_mounts_each_path_once_and_never_exposes_secrets(self):
        self.run_manager('install', '--runtime', 'docker', '--panel', 'container')
        data = self.root / 'data/mcm'
        certificate, key = self.root / 'cert.pem', self.root / 'key.pem'
        certificate.touch(); key.touch()
        with self.config.open('a') as config:
            config.write(f'MCM_DB_PATH={data}/mcm.db\nMCM_TLS_CERT={certificate}\nMCM_TLS_KEY={key}\n'
                         'MCM_S3_SECRET_KEY=private-secret\n# comment=ignored\n')
        run = self.run_panel()
        self.assertEqual(run[0], 'docker')
        self.assertEqual(run.count(f'{data}:{data}'), 1)
        self.assertIn(f'{certificate}:{certificate}:ro', run)
        self.assertIn(f'{key}:{key}:ro', run)
        self.assertEqual(run[run.index('--user') + 1], '1000:1000')
        self.assertIn('MCM_S3_SECRET_KEY', run)
        self.assertNotIn('private-secret', ' '.join(run))
        self.assertNotIn('comment', ' '.join(run))

    def test_container_mode_unit_and_switching_back(self):
        self.run_manager('install', '--panel', 'container')
        unit = self.unit.read_text()
        self.assertIn(f'ExecStart="{self.env["MCM_BIN_DIR"]}/mcmctl" run-panel\n', unit)
        self.assertIn(f'ExecStopPost=-"{self.env["MCM_BIN_DIR"]}/mcmctl" remove-panel\n', unit)
        self.verify_with_systemd()
        self.run_manager('install')  # A reinstall keeps the choice.
        self.assertIn('run-panel', self.unit.read_text())
        self.run_manager('config', '--interactive', input_text=self.wizard_answers(panel='host', restart='no'))
        self.assertIn(f'ExecStart="{self.binary}"\n', self.unit.read_text())
        self.assertNotIn('mcmctl"', self.unit.read_text())
        self.run_manager('config', '--interactive', input_text=self.wizard_answers(panel='container', restart='yes'))
        self.assertIn('run-panel', self.unit.read_text())

    def test_container_mode_failed_update_restores_the_previous_version(self):
        self.run_manager('install', '--panel', 'container')
        unit = self.unit.read_text()
        self.run_manager('update', '--local', ok=False, MCM_TEST_VERSION='two', MCM_TEST_UNREADY_VERSION='version: two')
        self.assertIn('version: one', self.binary.read_text())
        self.assertEqual(self.unit.read_text(), unit)

    def test_container_mode_rejects_setups_that_cannot_work_before_building(self):
        for args, env, message in (
            (['--runtime', 'docker'], {'MCM_TEST_DOCKER_INFO': 'Ubuntu [name=rootless]'}, 'Rootless Docker'),
            (['--runtime', 'docker'], {'MCM_TEST_DOCKER_INFO': 'Docker Desktop []'}, 'Docker Desktop'),
            (['--runtime', 'docker', '--data-dir', str(self.root / 'a:b')], {}, 'colon'),
        ):
            with self.subTest(message=message):
                self.config.unlink(missing_ok=True)
                result = self.run_manager('install', '--panel', 'container', *args, ok=False, **env)
                self.assertIn(message, result.stderr)
                self.assertFalse(self.binary.exists())
        self.assertFalse(any(call[1] == 'build' for call in self.calls() if call[0] == 'docker'))
        self.run_manager('install', '--panel', 'vm', ok=False)

    def test_url_follows_the_configured_address(self):
        self.run_manager('url', ok=False)
        self.config.parent.mkdir(parents=True, exist_ok=True)
        self.config.write_text('MCM_ADDR=127.0.0.1:9000\nMCM_HTTP_ONLY=true\n')
        self.assertEqual(self.run_manager('url').stdout, 'http://127.0.0.1:9000\n')

    def test_quick_install_cancel_saves_nothing(self):
        self.run_manager('install', '--quick', '--port', '9090', input_text='\n\n\n\ncancel\n')
        self.assertFalse(self.config.exists())
        self.assertFalse(self.binary.exists())

    def test_quick_install_suggests_a_free_port(self):
        with socket.socket() as busy:
            busy.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                busy.bind(('127.0.0.1', 8080))
                busy.listen()
            except OSError:
                pass  # Something else already holds the port, which tests the same thing.
            self.run_manager('install', '--quick', input_text='\n\n\n\n\n')
        self.assertRegex(self.config.read_text(), r'(?m)^MCM_ADDR=:80(8[1-9]|9\d)$')

    def test_install_adds_command_to_path_once(self):
        for _ in range(2):
            self.run_manager('install')
        for name in ('.profile', '.bashrc'):
            self.assertEqual((self.home / name).read_text().count('# Added by mcmctl'), 1, name)
        result = subprocess.run(['bash', '-c', 'set -u; . "$HOME/.bashrc"; . "$HOME/.profile"; printf %s "$PATH"'],
                                env=self.env, text=True, capture_output=True)
        self.assertEqual(result.stdout, self.env['MCM_BIN_DIR'] + ':' + self.env['PATH'], result.stderr)

    def test_install_updates_the_file_each_shell_reads(self):
        (self.home / '.bash_profile').write_text('# existing\n')
        self.run_manager('install')
        self.assertTrue((self.home / '.bash_profile').read_text().startswith('# existing\n'))
        self.assertIn('# Added by mcmctl', (self.home / '.bash_profile').read_text())
        self.assertFalse((self.home / '.profile').exists())
        self.run_manager('install', SHELL='/usr/bin/zsh', ZDOTDIR='')
        self.assertIn('# Added by mcmctl', (self.home / '.zshrc').read_text())
        self.run_manager('install', SHELL='/usr/bin/fish')
        self.assertIn('set -gx PATH', (Path(self.env['XDG_CONFIG_HOME']) / 'fish/conf.d/mcm.fish').read_text())

    def test_install_leaves_shell_files_alone_when_command_is_reachable(self):
        self.run_manager('install', PATH=self.env['PATH'] + os.pathsep + self.env['MCM_BIN_DIR'])
        self.assertEqual(list(self.home.iterdir()), [])

    def git(self, directory, *args):
        result = subprocess.run(
            [REAL_GIT, '-C', str(directory), *args], env=self.env,
            text=True, capture_output=True,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result.stdout.strip()

    def prepare_real_git(self, remote_name='origin', remote_branch='main', tracking=False):
        self.env.update({
            'MCM_TEST_REAL_GIT': REAL_GIT,
            'GIT_CONFIG_NOSYSTEM': '1',
            'GIT_CONFIG_GLOBAL': os.devnull,
            'GIT_AUTHOR_NAME': 'MCM Tests',
            'GIT_AUTHOR_EMAIL': 'mcm@example.invalid',
            'GIT_COMMITTER_NAME': 'MCM Tests',
            'GIT_COMMITTER_EMAIL': 'mcm@example.invalid',
            'GIT_TERMINAL_PROMPT': '0',
        })
        self.git(self.source, 'init', '--initial-branch=main')
        self.git(self.source, 'add', 'mcmctl', 'Dockerfile', 'go.mod')
        self.git(self.source, 'commit', '-m', 'Initial source')
        self.remote = self.root / 'remote.git'
        self.remote.mkdir()
        self.git(self.remote, 'init', '--bare', '--initial-branch=' + remote_branch)
        self.git(self.source, 'remote', 'add', remote_name, str(self.remote))
        push_args = ['push'] + (['--set-upstream'] if tracking else [])
        self.git(self.source, *push_args, remote_name, 'main:' + remote_branch)
        self.writer = self.root / 'remote writer'
        self.git(self.root, 'clone', str(self.remote), str(self.writer))
        self.run_manager('install')
        self.clear_calls()

    def advance_remote(self):
        (self.writer / 'remote-change').write_text('new source')
        self.git(self.writer, 'add', 'remote-change')
        self.git(self.writer, 'commit', '-m', 'Advance remote')
        self.git(self.writer, 'push', 'origin', 'HEAD')
        return self.git(self.writer, 'rev-parse', 'HEAD')

    def test_pinned_update_installs_approved_commit_even_if_remote_advances(self):
        self.prepare_real_git(tracking=True)
        approved = self.advance_remote()
        (self.writer / 'later-change').write_text('later commit')
        self.git(self.writer, 'add', 'later-change')
        self.git(self.writer, 'commit', '-m', 'Advance after approval')
        self.git(self.writer, 'push', 'origin', 'HEAD')
        self.run_manager('update', '--commit', approved)
        self.assertEqual(self.git(self.source, 'rev-parse', 'HEAD'), approved)
        self.assertNotIn('later-change', [path.name for path in self.source.iterdir()])
        self.assertIn(approved, self.binary.read_text())

    def test_pinned_update_rejects_a_different_built_binary_before_stopping(self):
        self.prepare_real_git(tracking=True)
        approved = self.advance_remote()
        self.env['MCM_TEST_BUILD_COMMIT'] = 'a' * 40
        result = self.run_manager('update', '--commit', approved, ok=False)
        self.assertIn('Built binary differs from approved commit', result.stderr + result.stdout)
        self.assertTrue((self.root / 'active').exists())

    def test_install_creates_config_before_start_and_embeds_frontend(self):
        self.run_manager('install', '--runtime', 'podman')
        config = self.config.read_text()
        self.assertNotIn('MCM_SESSION_SECRET=', config)
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        self.assertIn('MCM_CONTAINER_RUNTIME=podman', config)
        self.assertIn('MCM_CONTAINER_HOST=unix://' + self.socket_dir.name, config)
        self.assertIn('ExecStart="' + str(self.binary) + '"', self.unit.read_text())
        self.assertIn('EnvironmentFile=' + str(self.config) + '\n', self.unit.read_text())
        self.assertIn('Environment="XDG_CONFIG_HOME=' + self.env['XDG_CONFIG_HOME'] + '"', self.unit.read_text())
        self.assertIn('WorkingDirectory=' + str(self.home) + '\n', self.unit.read_text())
        builds = [call for call in self.calls() if call[:2] == ['podman', 'build']]
        self.assertEqual(len(builds), 1)
        self.assertIn('--target', builds[0])
        self.assertIn('go', builds[0])
        self.assertIn('MCM_BUILD_COMMIT=unknown', builds[0])
        self.assertIn('MCM_BUILD_DIRTY=false', builds[0])
        self.assertTrue(any(arg.startswith('MCM_BUILD_TIME=') for arg in builds[0]))
        self.assertTrue((self.root / 'active').exists())

    def test_unit_paths_with_spaces_and_literal_specifiers(self):
        self.env['XDG_CONFIG_HOME'] = str(self.root / 'config %n with spaces')
        self.env['MCM_BIN_DIR'] = str(self.root / 'bin %n with spaces')
        self.config = Path(self.env['XDG_CONFIG_HOME']) / 'mcm/mcm.env'
        self.binary = Path(self.env['MCM_BIN_DIR']) / 'mcm'
        self.unit = Path(self.env['XDG_CONFIG_HOME']) / 'systemd/user/mcm.service'
        self.run_manager('install')
        unit = self.unit.read_text()
        self.assertIn('ExecStart="' + str(self.binary).replace('%', '%%') + '"\n', unit)
        self.assertIn('EnvironmentFile=' + str(self.config).replace('%', '%%') + '\n', unit)
        self.assertNotIn('EnvironmentFile="', unit)
        self.assertNotIn('WorkingDirectory="', unit)
        self.verify_with_systemd()

    def verify_with_systemd(self, expect_valid=True):
        if not SYSTEMD_ANALYZE:
            return
        # Resolve Podman's dependency without installing or starting its service.
        (self.unit.parent / 'podman.socket').write_text('[Socket]\nListenStream=/tmp/mcm-test-not-started.sock\n')
        (self.unit.parent / 'podman.service').write_text('[Service]\nExecStart=/bin/true\n')
        result = subprocess.run(
            [SYSTEMD_ANALYZE, '--user', 'verify', '--man=no', str(self.unit)],
            env={**os.environ, 'SYSTEMD_UNIT_PATH': str(self.unit.parent) + ':'},
            text=True, capture_output=True,
        )
        if expect_valid:
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn('not absolute', result.stderr)

    @unittest.skipUnless(SYSTEMD_ANALYZE, 'systemd-analyze is available on Linux')
    def test_generated_service_passes_real_systemd_verification(self):
        self.run_manager('install')
        self.verify_with_systemd()

    @unittest.skipUnless(SYSTEMD_ANALYZE, 'systemd-analyze is available on Linux')
    def test_documented_repair_restores_a_valid_unit(self):
        self.run_manager('install')
        original = self.unit.read_text()
        broken_lines = []
        for line in original.splitlines():
            if line.startswith(('EnvironmentFile=', 'WorkingDirectory=')):
                key, value = line.split('=', 1)
                line = key + '="' + value + '"'
            broken_lines.append(line)
        self.unit.write_text('\n'.join(broken_lines) + '\n')
        self.verify_with_systemd(expect_valid=False)
        subprocess.run([
            'sed', '-i.bak', '-E', r's/^(EnvironmentFile|WorkingDirectory)="(.*)"$/\1=\2/',
            str(self.unit),
        ], check=True)
        self.assertEqual(self.unit.read_text(), original)
        self.assertTrue(Path(str(self.unit) + '.bak').exists())
        self.verify_with_systemd()

    def test_reinstall_preserves_secret_settings_and_database(self):
        self.run_manager('install')
        original_config = self.config.read_text() + 'MCM_PORT_RANGE=31000-31100\n'
        self.config.write_text(original_config)
        database = self.root / 'data/mcm/mcm.db'
        database.write_text('existing users and servers')
        self.run_manager('install')
        self.assertEqual(self.config.read_text(), original_config)
        self.assertEqual(database.read_text(), 'existing users and servers')

    def test_repairs_legacy_unit_with_missing_environment_file(self):
        self.unit.parent.mkdir(parents=True)
        self.unit.write_text('[Service]\nExecStart=/usr/local/bin/mcm\nEnvironmentFile=%h/.config/mcm/mcm.env\n')
        self.run_manager('install', '--runtime', 'podman')
        self.assertTrue(self.config.is_file())
        self.assertIn(str(self.binary), self.unit.read_text())
        self.assertIn('ExecStart=/usr/local/bin/mcm', (self.config.parent / 'previous.service').read_text())

    def test_custom_existing_data_and_port(self):
        data = self.root / 'existing worlds'
        self.run_manager('install', '--data-dir', str(data), '--port', '9090')
        self.assertIn('MCM_DATA_DIR=' + str(data), self.config.read_text())
        self.assertIn('MCM_ADDR=:9090', self.config.read_text())
        probes = [call for call in self.calls() if call[0] == 'curl']
        self.assertTrue(probes)
        for call in probes:
            self.assertIn('https://127.0.0.1:9090/readyz', call)
            self.assertIn('--cacert', call)
            self.assertIn(str(data / 'tls/cert.pem'), call)
            self.assertNotIn('--insecure', call)

    def test_http_only_readiness_probe(self):
        self.config.parent.mkdir(parents=True)
        self.config.write_text('MCM_HTTP_ONLY=true\n')
        self.run_manager('install')
        probes = [call for call in self.calls() if call[0] == 'curl']
        self.assertTrue(probes)
        for call in probes:
            self.assertIn('http://127.0.0.1:8080/readyz', call)
            self.assertNotIn('--cacert', call)

    def test_supplied_certificate_readiness_uses_system_trust(self):
        self.config.parent.mkdir(parents=True)
        self.config.write_text('MCM_TLS_CERT=/certs/public.pem\nMCM_TLS_KEY=/certs/private.pem\n')
        self.run_manager('install')
        probes = [call for call in self.calls() if call[0] == 'curl']
        self.assertTrue(probes)
        for call in probes:
            self.assertIn('https://127.0.0.1:8080/readyz', call)
            self.assertNotIn('--cacert', call)
            self.assertNotIn('--insecure', call)

    def test_failed_upgrade_can_restore_legacy_http_binary(self):
        self.run_manager('install')
        result = self.run_manager(
            'update', '--local', ok=False, MCM_TEST_VERSION='two',
            MCM_TEST_FAIL_VERSION='version: two', MCM_TEST_HTTP_ONLY_VERSION='version: one',
        )
        self.assertIn('previous version is running', result.stderr)
        self.assertNotIn('Rollback needs attention', result.stderr)
        self.assertIn('version: one', self.binary.read_text())
        self.assertTrue(any('http://127.0.0.1:8080/readyz' in call for call in self.calls()))

    def test_example_database_setting_uses_native_data_directory(self):
        db_setting = next(line for line in (ROOT / '.env.example').read_text().splitlines()
                          if line.startswith('MCM_DB_PATH='))
        self.config.parent.mkdir(parents=True)
        data = self.root / 'existing native data'
        data.mkdir()
        database = data / 'mcm.db'
        database.write_text('existing users and servers')
        self.config.write_text('MCM_DATA_DIR=' + str(data) + '\n' + db_setting + '\n')
        self.run_manager('install')
        self.run_manager('backup')
        backup = Path((self.config.parent / 'last-backup').read_text().strip())
        self.assertEqual((backup / 'database-path').read_text().strip(), str(database))
        self.assertEqual((backup / 'database').read_text(), 'existing users and servers')

    def test_separate_backup_media_is_created_and_preserved_on_reinstall(self):
        backups = self.root / 'backup drive/server archives'
        result = self.run_manager('install', '--backup-dir', str(backups))
        self.assertTrue(backups.is_dir())
        self.assertIn('MCM_BACKUP_DIR=' + str(backups) + '\n', self.config.read_text())
        self.assertIn('Server backups: ' + str(backups), result.stdout)
        (backups / 'archive.tar.gz').write_text('existing backup')
        config = self.config.read_text()
        self.run_manager('install')
        self.assertEqual(self.config.read_text(), config)
        self.assertEqual((backups / 'archive.tar.gz').read_text(), 'existing backup')

    def test_separate_backup_media_requires_absolute_path(self):
        result = self.run_manager('install', '--backup-dir', 'relative/backups', ok=False)
        self.assertIn('Use an absolute path', result.stderr)
        self.assertFalse(any(call[:2] == ['podman', 'build'] for call in self.calls()))

    def test_unwritable_backup_media_does_not_stop_running_panel(self):
        self.run_manager('install')
        backups = self.root / 'read only backup drive'
        backups.mkdir()
        self.config.write_text(self.config.read_text() + 'MCM_BACKUP_DIR=' + str(backups) + '\n')
        backups.chmod(0o555)
        self.clear_calls()
        try:
            result = self.run_manager('update', '--local', ok=False)
        finally:
            backups.chmod(0o755)
        self.assertIn('MCM_BACKUP_DIR is not writable', result.stderr)
        self.assertFalse(any(call[:2] == ['podman', 'build'] for call in self.calls()))
        self.assertNotIn(['systemctl', '--user', 'stop', 'mcm.service'], self.calls())
        self.assertTrue((self.root / 'active').exists())

    def test_custom_database_path_is_preserved(self):
        self.config.parent.mkdir(parents=True)
        database = self.root / 'separate database/panel.db'
        database.parent.mkdir()
        database.write_text('existing users and servers')
        db_setting = 'MCM_DB_PATH=' + str(database)
        self.config.write_text(db_setting + '\n')
        self.run_manager('install')
        self.assertIn(db_setting, self.config.read_text())
        self.assertEqual(database.read_text(), 'existing users and servers')
        self.run_manager('backup')
        backup = Path((self.config.parent / 'last-backup').read_text().strip())
        self.assertEqual((backup / 'database').read_text(), 'existing users and servers')

    def test_install_rejects_unwritable_database_before_build_or_start(self):
        self.config.parent.mkdir(parents=True)
        database = self.root / 'read only database/panel.db'
        database.parent.mkdir()
        database.write_text('existing database')
        for target in (database.parent, database):
            with self.subTest(target=target):
                self.config.write_text('MCM_DB_PATH=' + str(database) + '\n')
                target.chmod(0o555 if target.is_dir() else 0o444)
                try:
                    result = self.run_manager('install', ok=False)
                finally:
                    target.chmod(0o755 if target.is_dir() else 0o644)
                self.assertIn('Cannot write the SQLite database at ' + str(database), result.stderr)
                self.assertIn('leave MCM_DB_PATH empty', result.stderr)
                self.assertIn(str(self.config), result.stderr)
                self.assertNotIn('.setup.', result.stderr)
                self.assertFalse(any(call[:2] == ['podman', 'build'] for call in self.calls()))
                self.assertNotIn(['systemctl', '--user', 'start', 'mcm.service'], self.calls())
                self.assertEqual(database.read_text(), 'existing database')

    def test_update_rejects_unwritable_database_without_stopping_panel(self):
        self.run_manager('install')
        original_binary = self.binary.read_bytes()
        database_dir = self.root / 'read only database'
        database_dir.mkdir()
        config = self.config.read_text() + 'MCM_DB_PATH=' + str(database_dir / 'panel.db') + '\n'
        self.config.write_text(config)
        database_dir.chmod(0o555)
        self.clear_calls()
        try:
            result = self.run_manager('update', ok=False)
        finally:
            database_dir.chmod(0o755)
        self.assertIn('leave MCM_DB_PATH empty', result.stderr)
        self.assertEqual(self.binary.read_bytes(), original_binary)
        self.assertEqual(self.config.read_text(), config)
        self.assertTrue((self.root / 'active').exists())
        self.assertNotIn(['systemctl', '--user', 'stop', 'mcm.service'], self.calls())
        self.assertFalse(any(call[:2] == ['podman', 'build'] or 'pull' in call for call in self.calls()))

    def test_docker_install_does_not_require_podman_socket(self):
        self.run_manager('install', '--runtime', 'docker')
        self.assertIn('MCM_CONTAINER_RUNTIME=docker', self.config.read_text())
        self.assertNotIn('podman.socket', self.unit.read_text())
        self.assertFalse(any(call[0] == 'podman' for call in self.calls()))

    def test_build_failure_leaves_running_version_untouched(self):
        self.run_manager('install')
        old_binary = self.binary.read_bytes()
        self.clear_calls()
        self.run_manager('update', '--local', ok=False, MCM_TEST_BUILD_FAIL='1')
        self.assertEqual(self.binary.read_bytes(), old_binary)
        self.assertTrue((self.root / 'active').exists())
        self.assertNotIn(['systemctl', '--user', 'stop', 'mcm.service'], self.calls())

    def test_binary_extraction_failure_leaves_running_version_untouched(self):
        self.run_manager('install')
        old_binary = self.binary.read_bytes()
        self.clear_calls()
        self.run_manager('update', '--local', ok=False, MCM_TEST_COPY_FAIL='1')
        self.assertEqual(self.binary.read_bytes(), old_binary)
        self.assertNotIn(['systemctl', '--user', 'stop', 'mcm.service'], self.calls())
        self.assertIn(['podman', 'rm', '-f', 'build-container'], self.calls())

    def test_failed_readiness_restores_running_version(self):
        self.run_manager('install')
        result = self.run_manager('update', '--local', ok=False, MCM_TEST_VERSION='two', MCM_TEST_UNREADY_VERSION='version: two')
        self.assertIn('previous version is running', result.stderr)
        self.assertIn('version: one', self.binary.read_text())
        self.assertTrue((self.root / 'active').exists())

    def test_backup_preserves_stopped_state_and_sqlite_sidecars(self):
        self.run_manager('install')
        database = self.root / 'data/mcm/mcm.db'
        database.write_text('database')
        Path(str(database) + '-wal').write_text('wal')
        self.run_manager('stop')
        self.run_manager('backup')
        self.assertFalse((self.root / 'active').exists())
        backup = Path((self.config.parent / 'last-backup').read_text().strip())
        self.assertEqual((backup / 'database-wal').read_text(), 'wal')

    def test_invalid_port_does_not_start_or_stop_services(self):
        self.run_manager('install', '--port', 'not-a-port', ok=False)
        self.assertFalse(any(call[0] == 'systemctl' for call in self.calls()))

    def test_existing_panel_container_requires_explicit_migration(self):
        result = self.run_manager('install', ok=False, MCM_TEST_PANEL_CONTAINER='1')
        self.assertIn('existing host data directory', result.stderr)
        self.assertFalse(self.binary.exists())
        self.assertFalse(self.config.exists())

    def test_update_preserves_config_and_supports_rollback(self):
        self.run_manager('install')
        old_config = self.config.read_bytes()
        database = self.root / 'data/mcm/mcm.db'
        database.write_text('old schema')
        self.run_manager('update', '--local', MCM_TEST_VERSION='two')
        self.assertIn('version: two', self.binary.read_text())
        self.assertEqual(self.config.read_bytes(), old_config)
        self.run_manager('rollback')
        self.assertIn('version: one', self.binary.read_text())
        self.assertEqual(database.read_text(), 'old schema')

    def test_failed_start_restores_binary_and_pre_migration_database(self):
        self.run_manager('install')
        database = self.root / 'data/mcm/mcm.db'
        database.write_text('old schema')
        result = self.run_manager(
            'update', '--local', ok=False, MCM_TEST_VERSION='two',
            MCM_TEST_FAIL_VERSION='version: two', MCM_TEST_DATABASE=str(database),
            MCM_UPDATE_PROGRESS_FILE=str(self.root / 'update-progress'),
        )
        self.assertIn('previous version is running', result.stderr)
        self.assertIn('version: one', self.binary.read_text())
        self.assertEqual(database.read_text(), 'old schema')
        self.assertTrue((self.root / 'active').exists())
        self.assertEqual((self.root / 'update-progress').read_text().strip(), 'rollback')

    def test_update_reports_milestones_at_the_corresponding_operations(self):
        self.run_manager('install')
        progress = self.root / 'update-progress'
        self.run_manager('update', MCM_UPDATE_PROGRESS_FILE=str(progress))
        observations = [json.loads(line) for line in (self.root / 'progress-observations').read_text().splitlines()]
        self.assertIn(['git', ['-C', str(self.source), 'pull', '--ff-only'], 'source'], observations)
        self.assertTrue(any(name == 'podman' and args[0] == 'build' and stage == 'build' for name, args, stage in observations))
        self.assertIn(['systemctl', ['--user', 'stop', 'mcm.service'], 'backup'], observations)
        self.assertIn(['systemctl', ['--user', 'start', 'mcm.service'], 'restart'], observations)
        self.assertTrue(any(name == 'curl' and stage == 'verify' for name, _, stage in observations))
        self.assertEqual(progress.read_text().strip(), 'verify')

    def test_progress_reporting_failure_does_not_abort_the_update(self):
        self.run_manager('install')
        result = self.run_manager('update', '--local', MCM_TEST_VERSION='two', MCM_UPDATE_PROGRESS_FILE=str(self.root / 'missing/update-progress'))
        self.assertIn('Could not report update progress', result.stderr)
        self.assertIn('version: two', self.binary.read_text())
        self.assertTrue((self.root / 'active').exists())

    def test_dirty_checkout_is_not_pulled_or_stopped(self):
        self.run_manager('install')
        self.clear_calls()
        self.run_manager('update', ok=False, MCM_TEST_DIRTY='1')
        self.assertFalse(any('pull' in call for call in self.calls()))
        self.assertNotIn(['systemctl', '--user', 'stop', 'mcm.service'], self.calls())

    def test_update_uses_fast_forward(self):
        self.run_manager('install')
        self.clear_calls()
        self.run_manager('update')
        self.assertIn(['git', '-C', str(self.source), 'pull', '--ff-only'], self.calls())

    def test_update_without_upstream_pulls_same_branch_from_origin(self):
        self.run_manager('install')
        self.clear_calls()
        result = self.run_manager('update', MCM_TEST_NO_UPSTREAM='1')
        self.assertIn('Updating source checkout: ' + str(self.source), result.stdout)
        self.assertIn('No upstream configured for main; using origin/main.', result.stdout)
        self.assertIn(['git', '-C', str(self.source), 'pull', '--ff-only', 'origin', 'refs/heads/main'], self.calls())

    def test_detached_checkout_is_not_pulled_built_or_stopped(self):
        self.run_manager('install')
        self.clear_calls()
        result = self.run_manager('update', ok=False, MCM_TEST_DETACHED='1')
        self.assertIn('detached HEAD', result.stderr)
        self.assertFalse(any('pull' in call or call[:2] == ['podman', 'build'] for call in self.calls()))
        self.assertNotIn(['systemctl', '--user', 'stop', 'mcm.service'], self.calls())

    def test_git_status_failure_is_not_treated_as_clean_checkout(self):
        self.run_manager('install')
        self.clear_calls()
        self.run_manager('update', ok=False, MCM_TEST_STATUS_FAIL='1')
        self.assertFalse(any('pull' in call or call[:2] == ['podman', 'build'] for call in self.calls()))
        self.assertNotIn(['systemctl', '--user', 'stop', 'mcm.service'], self.calls())

    @unittest.skipUnless(REAL_GIT, 'git is required')
    def test_real_git_fast_forwards_recorded_checkout_without_upstream(self):
        self.prepare_real_git()
        expected = self.advance_remote()
        # Invoke a copy elsewhere: updates must still use install.conf's checkout.
        invocation = self.root / 'other checkout'
        invocation.mkdir()
        shutil.copy(self.source / 'mcmctl', invocation / 'mcmctl')
        recorded_source = self.source
        self.source = invocation
        result = self.run_manager('update', MCM_TEST_VERSION='two')
        self.assertIn('Updating source checkout: ' + str(recorded_source), result.stdout)
        self.assertEqual(self.git(recorded_source, 'rev-parse', 'HEAD'), expected)
        self.assertIn('version: two', self.binary.read_text())

    @unittest.skipUnless(REAL_GIT, 'git is required')
    def test_update_repairs_stale_nested_source_path(self):
        self.prepare_real_git()
        expected = self.advance_remote()
        nested = self.source / self.source.name
        nested.mkdir()
        self.git(nested, 'init', '--initial-branch=main')
        # The saved nested repository has no origin; the invoked checkout does.
        with (self.source / '.git/info/exclude').open('a') as exclude:
            exclude.write('\n/' + nested.name + '/\n')
        state = self.config.parent / 'install.conf'
        state.write_text('SOURCE_DIR=' + str(nested) + '\n')
        result = self.run_manager('update', MCM_TEST_VERSION='two')
        self.assertIn('replacing recorded path: ' + str(nested), result.stdout)
        self.assertEqual(self.git(self.source, 'rev-parse', 'HEAD'), expected)
        self.assertEqual(state.read_text(), 'SOURCE_DIR=' + str(self.source) + '\n')
        self.assertIn('version: two', self.binary.read_text())
        self.assertFalse(any(call[:3] == ['git', '-C', str(nested)] for call in self.calls()))
        # The installed command must use the repaired path on subsequent runs.
        result = self.run_manager('update', script=self.binary.parent / 'mcmctl')
        self.assertIn('Updating source checkout: ' + str(self.source), result.stdout)

    @unittest.skipUnless(REAL_GIT, 'git is required')
    def test_installed_update_uses_recorded_source_from_another_checkout(self):
        self.prepare_real_git()
        expected = self.advance_remote()
        self.run_manager('update', script=self.binary.parent / 'mcmctl', cwd=self.writer)
        self.assertEqual(self.git(self.source, 'rev-parse', 'HEAD'), expected)
        self.assertIn(['git', '-C', str(self.source), 'pull', '--ff-only', 'origin', 'refs/heads/main'], self.calls())

    def test_local_update_builds_invoked_checkout_and_repairs_missing_source(self):
        self.run_manager('install')
        state = self.config.parent / 'install.conf'
        state.write_text('SOURCE_DIR=' + str(self.root / 'missing checkout') + '\n')
        self.clear_calls()
        self.run_manager('update', '--local')
        builds = [call for call in self.calls() if call[:2] == ['podman', 'build']]
        self.assertEqual(builds[0][-1], str(self.source))
        # Local builds may read the revision/dirty flag to stamp the binary,
        # while still never pulling or changing the source checkout.
        git_calls = [call for call in self.calls() if call[0] == 'git']
        self.assertTrue(all(call[3] in ('rev-parse', 'status') for call in git_calls))
        self.assertEqual(state.read_text(), 'SOURCE_DIR=' + str(self.source) + '\n')

    def test_failed_update_does_not_save_replacement_source(self):
        self.run_manager('install')
        state = self.config.parent / 'install.conf'
        original = 'SOURCE_DIR=' + str(self.root / 'previous checkout') + '\n'
        state.write_text(original)
        for failure in ('MCM_TEST_BUILD_FAIL', 'MCM_TEST_UNREADY_VERSION'):
            with self.subTest(failure=failure):
                self.run_manager('update', '--local', ok=False, MCM_TEST_VERSION='two',
                                 **{failure: 'version: two'})
                self.assertEqual(state.read_text(), original)
                self.assertIn('version: one', self.binary.read_text())
                self.assertTrue((self.root / 'active').exists())

    @unittest.skipUnless(REAL_GIT, 'git is required')
    def test_missing_origin_reports_source_repair_without_build_or_stop(self):
        self.prepare_real_git()
        self.git(self.source, 'remote', 'remove', 'origin')
        result = self.run_manager('update', ok=False)
        self.assertIn('No origin remote exists in ' + str(self.source), result.stderr)
        self.assertIn('correct SOURCE_DIR in ' + str(self.config.parent / 'install.conf'), result.stderr)
        self.assertFalse(any('pull' in call or call[:2] == ['podman', 'build'] for call in self.calls()))
        self.assertNotIn(['systemctl', '--user', 'stop', 'mcm.service'], self.calls())

    @unittest.skipUnless(REAL_GIT, 'git is required')
    def test_real_git_respects_custom_upstream_remote_and_branch(self):
        self.prepare_real_git(remote_name='upstream', remote_branch='release', tracking=True)
        expected = self.advance_remote()
        self.run_manager('update')
        self.assertEqual(self.git(self.source, 'rev-parse', 'HEAD'), expected)

    @unittest.skipUnless(REAL_GIT, 'git is required')
    def test_real_git_divergence_leaves_panel_running(self):
        self.prepare_real_git()
        self.advance_remote()
        (self.source / 'local-change').write_text('local source')
        self.git(self.source, 'add', 'local-change')
        self.git(self.source, 'commit', '-m', 'Divergent local commit')
        original_head = self.git(self.source, 'rev-parse', 'HEAD')
        original_binary = self.binary.read_bytes()
        self.run_manager('update', ok=False)
        self.assertEqual(self.git(self.source, 'rev-parse', 'HEAD'), original_head)
        self.assertEqual(self.binary.read_bytes(), original_binary)
        self.assertTrue((self.root / 'active').exists())
        self.assertFalse(any(call[:2] == ['podman', 'build'] for call in self.calls()))
        self.assertNotIn(['systemctl', '--user', 'stop', 'mcm.service'], self.calls())

    @unittest.skipUnless(REAL_GIT, 'git is required')
    def test_real_git_missing_remote_branch_does_not_build_or_stop(self):
        self.prepare_real_git()
        self.git(self.source, 'checkout', '-b', 'local-only')
        self.run_manager('update', ok=False)
        self.assertTrue((self.root / 'active').exists())
        self.assertFalse(any(call[:2] == ['podman', 'build'] for call in self.calls()))
        self.assertNotIn(['systemctl', '--user', 'stop', 'mcm.service'], self.calls())

    def test_uninstall_keeps_settings_database_and_worlds(self):
        self.run_manager('install')
        data = self.root / 'data/mcm'
        (data / 'world').mkdir()
        (data / 'world/level.dat').write_text('world')
        self.run_manager('uninstall')
        self.assertFalse(self.binary.exists())
        self.assertFalse(self.unit.exists())
        self.assertTrue(self.config.exists())
        self.assertEqual((data / 'world/level.dat').read_text(), 'world')

    def test_secret_content_is_not_executed(self):
        self.config.parent.mkdir(parents=True)
        marker = self.root / 'must not exist'
        self.config.write_text('MCM_SESSION_SECRET=$(touch "' + str(marker) + '")\n')
        self.run_manager('install')
        self.assertFalse(marker.exists())

    def test_runtime_switch_requires_updating_explicit_host_config(self):
        self.run_manager('install', '--runtime', 'podman')
        self.run_manager('install', '--runtime', 'docker', ok=False)
        self.assertIn('MCM_CONTAINER_RUNTIME=podman', self.config.read_text())


if __name__ == '__main__':
    unittest.main()
