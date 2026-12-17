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
        self.config = self.root / 'etc/cockpit/jellyfin.toml'

    def deploy(self, action, ok=True):
        done = subprocess.run([str(ROOT / 'deploy'), action], capture_output=True, text=True,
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
        self.assertEqual(target.read_text(), 'keep')
        self.assertFalse(self.package.exists())


if __name__ == '__main__':
    unittest.main()
