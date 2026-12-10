# Desktop release verification

Public Windows desktop releases use two independent signatures:

- Windows Authenticode signs `alicerealm-desktop.exe` and the NSIS installer. This establishes the Windows publisher identity and includes an RFC 3161 timestamp.
- The Tauri updater signature authenticates the downloadable update artifact. It does not replace Authenticode.

The `Desktop Release` workflow requires these repository secrets for a tagged release:

- `WINDOWS_CERTIFICATE`: the raw PFX bytes encoded as base64.
- `WINDOWS_CERTIFICATE_PASSWORD`: the PFX export password.
- `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: the existing Tauri updater-signing credentials.

The workflow imports the PFX into the ephemeral runner certificate store, passes its thumbprint to Tauri, and fails unless both the application executable and installer have valid, timestamped Authenticode signatures. Do not publish locally built unsigned installers as public releases.

Before promoting a release, retain the workflow artifact and record:

1. `Get-FileHash -Algorithm SHA256` for the installer and executable.
2. `Get-AuthenticodeSignature` status, signer subject, and timestamp status.
3. Fresh install, first launch, uninstall, and in-place upgrade results on a clean Windows VM.
4. Windows build, Smart App Control mode, and relevant Code Integrity events.
5. Successful updater download, Tauri signature verification, and installation.

Signing establishes publisher identity but does not guarantee immediate Microsoft SmartScreen reputation. Reuse the same trusted certificate across releases and do not advise users to disable Smart App Control.
