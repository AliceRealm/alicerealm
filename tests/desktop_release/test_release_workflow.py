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

    def test_release_stages_machine_readable_signing_evidence(self):
        prepare = (
            ROOT / "scripts" / "release" / "prepare-desktop-release.ps1"
        ).read_text(encoding="utf-8")
        publisher = (
            ROOT / "scripts" / "release" / "publish-desktop.py"
        ).read_text(encoding="utf-8")
        self.assertIn("release-evidence.json", prepare)
        self.assertIn("Get-SignedArtifactEvidence", prepare)
        self.assertIn("TimeStamperCertificate", prepare)
        self.assertIn("release-evidence.json", publisher)

    def test_verify_job_runs_browser_e2e(self):
        self.assertIn("npm --prefix desktop run e2e", self.workflow)

    def test_verify_job_runs_desktop_rust_tests(self):
        self.assertIn("cargo test --locked", self.workflow)

    def test_verify_job_exercises_the_installed_nsis_package(self):
        self.assertIn("tauri.local-build.conf.json", self.workflow)
        self.assertIn("test-desktop-installer.ps1", self.workflow)
        self.assertGreaterEqual(self.workflow.count("'scripts/release/test-desktop-installer.ps1'"), 2)
        acceptance = (
            ROOT / "scripts" / "release" / "test-desktop-installer.ps1"
        ).read_text(encoding="utf-8")
        for required in (
            "Get-AliceRealmUninstallEntry",
            "Assert-InstallerRegistration",
            "Assert-ApplicationLaunchAndSingleton",
            "Assert-TrayRecoveryAndProcessRestart",
            "Checking tray close, singleton window restore, and process restart",
            "Checking an in-place overlay installation",
            "Uninstalling the CI package",
        ):
            self.assertIn(required, acceptance)


if __name__ == "__main__":
    unittest.main()
