"""The installer, run against a temporary root directory."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class DeployTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.package = self.root / 'usr/local/share/cockpit/jellyfin'
        self.config = self.root / 'etc/cockpit/cockpit-jellyfin.toml'
        self.former_config = self.root / 'etc/cockpit/jellyfin.toml'

    def deploy(self, *arguments, ok=True):
        done = subprocess.run([str(ROOT / 'deploy'), *arguments], capture_output=True, text=True,
                              env={**os.environ, 'COCKPIT_DEPLOY_TEST_ROOT': str(self.root)})
        self.assertEqual(done.returncode == 0, ok, done.stdout + done.stderr)
        return done.stdout + done.stderr

    def test_install_update_and_remove(self):
        self.assertIn('Not installed', self.deploy('status'))
        self.assertIn('API key', self.deploy('install'))
        self.assertIn('Up to date', self.deploy('status'))
        self.assertEqual({path.name for path in self.package.iterdir()},
                         {path.name for path in (ROOT / 'cockpit').iterdir()})
        self.assertEqual({path.stat().st_mode & 0o777 for path in self.package.iterdir()}, {0o644})
        self.assertEqual(self.package.stat().st_mode & 0o777, 0o755)
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)

        self.config.write_text('[server]\nurl = "https://media.example"\n')
        self.config.chmod(0o644)
        (self.package / 'jellyfin.js').write_text('older release')
        (self.package / 'shared').mkdir()
        (self.package / 'shared/retired.js').write_text('older release')
        self.assertIn('Update needed', self.deploy('status'))
        self.deploy('install')
        self.assertIn('Up to date', self.deploy('status'))
        self.assertIn('media.example', self.config.read_text(), 'settings are kept')
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600, 'and made private again')

        self.deploy('remove')
        self.assertFalse(self.package.exists())
        self.assertTrue(self.config.exists())
        self.assertEqual(list(self.package.parent.iterdir()), [], 'no staging directory is left')
        self.deploy('remove')

    def test_the_readme_installs_the_same_by_hand(self):
        lines = (ROOT / 'README.md').read_text().splitlines()
        self.deploy('install')
        hand = self.root / 'hand'
        (hand / 'etc/cockpit').mkdir(parents=True)  # comes with Cockpit
        commands = [line for line in lines if line.startswith('sudo install ')]
        self.assertEqual(len(commands), 3)
        for command in commands:
            command = command.replace('sudo ', '').replace(' /usr/', f' {hand}/usr/').replace(' /etc/', f' {hand}/etc/')
            subprocess.run(['sh', '-euc', command], cwd=ROOT, check=True)

        def installed(root):
            paths = [root / 'usr/local/share/cockpit', *(root / 'usr').rglob('jellyfin*'), *(root / 'usr/local/share/cockpit/jellyfin').iterdir(),
                     root / 'etc/cockpit/cockpit-jellyfin.toml']
            return {path.relative_to(root): (path.stat().st_mode & 0o777, path.is_file() and path.read_bytes()) for path in paths}
        self.assertEqual(installed(hand), installed(self.root))
        # Removing is only read here: a test must not run whatever "rm" the README says.
        self.assertEqual([line for line in lines if line.startswith('sudo rm ')],
                         ['sudo rm -r /usr/local/share/cockpit/jellyfin', 'sudo rm /etc/cockpit/cockpit-jellyfin.toml'])

    def test_foreign_directories_are_left_alone(self):
        self.package.mkdir(parents=True)
        (self.package / 'manifest.json').write_text('{"tools": {"other": {}}}')
        outside = self.root / 'outside'
        for action in ('install', 'remove'):
            self.assertIn('not this extension', self.deploy(action, ok=False))
        self.assertTrue((self.package / 'manifest.json').exists())
        self.package.rename(outside)
        self.package.symlink_to(outside)
        for action in ('install', 'remove'):
            self.assertIn('symbolic link', self.deploy(action, ok=False))
        self.assertTrue((outside / 'manifest.json').exists())

    def test_linked_configuration_is_refused(self):
        self.config.parent.mkdir(parents=True)
        target = self.root / 'elsewhere'
        target.write_text('keep')
        self.config.symlink_to(target)
        self.assertIn('symbolic link', self.deploy('install', ok=False))
        self.config.rename(self.former_config)
        self.assertIn('symbolic link', self.deploy('install', ok=False))
        self.assertEqual(target.read_text(), 'keep')
        self.assertFalse(self.package.exists())

    def test_configuration_under_the_former_name_is_moved(self):
        self.deploy('install')
        self.config.write_text('# mine\n')
        self.config.rename(self.former_config)
        self.assertIn('Moved', self.deploy('install'))
        self.assertEqual(self.config.read_text(), '# mine\n')
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        self.assertFalse(self.former_config.exists())
        self.assertNotIn('Moved', self.deploy('install'))

        # Two files: which one to use is not for the installer to guess.
        self.former_config.write_text('# other\n')
        (self.package / 'jellyfin.js').write_text('older release')
        self.assertIn('keep only the one', self.deploy('install', ok=False))
        self.assertEqual((self.config.read_text(), self.former_config.read_text()), ('# mine\n', '# other\n'))
        self.assertEqual((self.package / 'jellyfin.js').read_text(), 'older release', 'nothing is changed')

    def test_config_check(self):
        self.assertIn('INVALID', self.deploy('config-check', ok=False), 'missing file')
        self.deploy('install')
        self.assertIn('valid Jellyfin API key', self.deploy('config-check', ok=False), 'placeholder')
        key = 'ABCDEFGHIJKLMNOPQRSTUVWX'
        valid = self.config.read_text().replace('REPLACE_WITH_JELLYFIN_API_KEY', key)
        self.config.write_text(valid)
        output = self.deploy('config-check')
        self.assertIn('Configuration OK', output)
        self.assertNotIn(key, output)

        other = self.root / 'other file.toml'
        other.write_text(valid.replace('127.0.0.1', 'media.example'))
        output = self.deploy('config-check', str(other), ok=False)
        self.assertIn('Remote HTTP requires', output)
        self.assertNotIn(key, output)
        other.write_text(valid.replace('recent_limit = 12', 'recent_limit = 99'))
        output = self.deploy('config-check', str(other))
        self.assertIn('WARNING: Invalid display.recent_limit', output)
        self.assertIn('Configuration OK', output)


if __name__ == '__main__':
    unittest.main()
