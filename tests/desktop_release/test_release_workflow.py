import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]


class DesktopReleaseWorkflowTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.workflow = (ROOT / ".github" / "workflows" / "release-desktop.yml").read_text(
            encoding="utf-8"
        )

    def test_public_release_requires_both_signature_systems(self):
        for required in (
            "TAURI_SIGNING_PRIVATE_KEY",
            "WINDOWS_CERTIFICATE",
            "WINDOWS_CERTIFICATE_PASSWORD",
            "certificateThumbprint",
        ):
            self.assertIn(required, self.workflow)

    def test_release_verifies_timestamped_executable_and_installer(self):
        self.assertIn("Get-AuthenticodeSignature", self.workflow)
        self.assertIn("TimeStamperCertificate", self.workflow)
        self.assertIn("alicerealm-desktop.exe", self.workflow)
        self.assertIn("x64-setup.exe", self.workflow)

    def test_verify_job_runs_browser_e2e(self):
        self.assertIn("npm --prefix desktop run e2e", self.workflow)


if __name__ == "__main__":
    unittest.main()
