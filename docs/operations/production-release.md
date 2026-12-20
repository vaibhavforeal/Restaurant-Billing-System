# MasalaPOS Windows release checklist

Record the commit, version, operator, date, results and any exceptions for each candidate. Use a Windows x64 build PC with Node 24+ and a clean checkout. Keep the release machine separate from restaurant data.

## 1. Rehearse without production credentials

- [ ] Confirm the version in package.json and package-lock.json is the intended new release. Install dependencies with npm ci at the root and in website.
- [ ] Run the checks below and record all results. Use a disposable workspace. The smoke command replaces the demo and commercial staging directories.

~~~powershell
npm.cmd test
npm.cmd run test:packaging
npm.cmd run typecheck
npm.cmd run smoke:release
npm.cmd run check:css-isolation -w @masalapos/ui
npm.cmd run build -w @masalapos/portal
npm.cmd --prefix website test
npm.cmd --prefix website run build
~~~

The smoke command creates a temporary license key and checks demo login, clean setup, activation enforcement, signed modules and device registration with offline and loopback URL configurations. It then creates an unsigned Windows installer under .e2e-scratch, checks the update files and launches the unpacked commercial app. A separate profile and fresh SQLite store keep this run isolated. The runner checks the renderer, version, embedded configuration and unlicensed first-run state. The installer wizard and a real licensing service are outside this test. Never distribute QA files.

## 2. Prepare a signed candidate

- [ ] Set MASALAPOS_LICENSE_PUBLIC_KEY to the approved Ed25519 public PEM. Compare the preflight fingerprint with the licensing provider's record. Keep the private license key with the issuer.
- [ ] For online activation set MASALAPOS_LICENSE_SERVICE_URL to the approved HTTPS service. For offline activation leave it unset. Confirm the intended database migrations, admin access, enrollment, seat limits and renewals. Complete the [payment test checklist](../licensing-service-test-mode.md) when taking online payments.
- [ ] Supply WIN_CSC_LINK (or CSC_LINK) for the Windows code signing certificate and the corresponding WIN_CSC_KEY_PASSWORD (or CSC_KEY_PASSWORD) through the build machine's secret store. Do not commit credentials. Confirm the expected publisher and expiry.
- [ ] Decide whether to include [Captain Android](captain-app.md) and [Google Drive](google-drive-backups.md). Verify the intended configuration in the build log.
- [ ] Run the commands below. Preflight checks configuration presence and format. The build checks the signatures and actual files. The last command repeats verification without rebuilding or publishing.

~~~powershell
npm.cmd run release:check
npm.cmd run package:commercial
npm.cmd run release:verify
~~~

The production build requires signing. Verification checks matching trusted timestamped signatures on MasalaPOS.exe and the installer, the GitHub feed and publisher information, the updater version, filename, byte count, SHA-512 values and every differential block checksum. It also launches the unpacked app. Check the publisher identity against your approved certificate. Keep the installer, block map and latest.yml together.

## 3. Pilot and publish

- [ ] On a clean Windows PC check the publisher, installation, real activation or offline import, restart and uninstall. Verify no extra seat is taken on update.
- [ ] Test a previous version against a controlled update feed. Confirm pre-update backup, restart, data, sign-in and restore. For ForkFlow sites run the [separate migration](forkflow-upgrade.md) on a representative copy.
- [ ] Complete the [restaurant rollout checklist](rollout-checklist.md) including printer failures, payments, kitchen devices, network interruption and recovery. Record owner sign-off and a rollback contact.
- [ ] Follow [publishing instructions](updates.md). The release commands rebuild and verify before uploading. Stable creates a draft. Compare the draft files with the tested candidate and repeat the install check on the exact draft before publishing. Patch uploads a pre-release immediately, so use it only for an approved patch rollout.
- [ ] Monitor the first update and activation. If a defect appears, pause distribution, retain backups and reconcile any new sales before restoring. Never run an older application against a migrated database.
