"""Release verifier artifact-selection tests."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import verify_release as V


class ArtifactPathTests(unittest.TestCase):
    def test_signed_crx_is_required_by_default(self):
        paths = V.artifact_paths(Path('dist'))

        self.assertIn('chromium-crx', paths)
        self.assertEqual(paths['chromium-crx'].name, 'minibookmark-sync-2.4.1-chromium-sideload.crx')

    def test_explicit_skip_removes_only_the_signed_crx(self):
        paths = V.artifact_paths(Path('dist'), skip_crx=True)

        self.assertNotIn('chromium-crx', paths)
        self.assertEqual(set(paths), {'chromium-zip', 'gecko-mv2', 'gecko-persistent', 'edge-unpacked'})

    def test_skip_keeps_other_artifact_overrides(self):
        paths = V.artifact_paths(Path('dist'), ['chromium-zip=custom.zip'], skip_crx=True)

        self.assertNotIn('chromium-crx', paths)
        self.assertEqual(paths['chromium-zip'], Path('custom.zip'))

    def test_invalid_override_is_rejected(self):
        with self.assertRaises(ValueError):
            V.artifact_paths(Path('dist'), ['unknown=custom.zip'])


if __name__ == '__main__':
    unittest.main()
