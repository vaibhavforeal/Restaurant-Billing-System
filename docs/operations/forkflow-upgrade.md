# Upgrade a ForkFlow 0.7.0 restaurant to MasalaPOS

Use this procedure for a licensed main counter on the same PC. Schedule downtime before installing or launching MasalaPOS. A normal MasalaPOS update cannot find the separate ForkFlow profile.

1. Finish open orders, reconcile totals and record the last bill number, staff, devices, active modules and plan. Take a verified backup, quit ForkFlow from the tray and disable its automatic startup. Keep a protected copy of the entire old data directory, including installation.json, database sidecars and backups.
2. Confirm the actual source in ForkFlow. Check FORKFLOW_DATA_DIR or the data folder under the ForkFlow or forkflow-desktop profile in AppData. Confirm the destination for the same Windows user. If MASALAPOS_DATA_DIR is configured, use that path. Stop if the destination already exists and reconcile the two stores separately.
3. From a trusted release checkout with dependencies installed, run the following in PowerShell. Adjust both paths for this PC. The parent must exist and the destination must be new.

   ~~~powershell
   $old = Join-Path $env:APPDATA 'forkflow-desktop\data'
   $new = Join-Path $env:APPDATA 'masalapos-desktop\data'
   New-Item -ItemType Directory -Force -Path (Split-Path -Parent $new) | Out-Null
   node --import tsx tools/upgrade-forkflow.ts $old $new
   ~~~

   The tool locks the source, snapshots forkflow.db through SQLite and checks integrity and foreign keys before and after migrating the copy. It preserves the installation identity, clears copied sessions and publishes the new directory only after success. It leaves old backups and auxiliary files in the original profile. If any check fails, stop and investigate before starting either app.

4. Use a commercial build with the same license verification key and offline installer activation. Avoid enrolling a second installation. On first start confirm the existing restaurant appears. If asked to set up a new restaurant, quit immediately and check the data path. Sign in locally as admin and rejoin the main counter if prompted. Usernames come from names (Asha K becomes ashak, duplicates get numeric suffixes). The old PIN is the initial password. Set individual passwords before reconnecting the staff network and confirm the admin approval PIN.
5. Check Settings > Plan for the original installation ID, dates, device limit and modules. Legacy signed grants retain recipe and QR choices. Check other entitlements with the provider and issue an updated grant for the same installation where needed. Verify totals, last invoice, payments, menu, stock and users. Check devices, join codes, printer routing and backups using the [rollout checklist](rollout-checklist.md). Create a fresh MasalaPOS backup and test recovery before trading.

## Rollback

Before any new sales, quit MasalaPOS, disable its auto-start, retain the failed copy for diagnosis and restart ForkFlow with its original data. Never point an older program at the upgraded database. If either store has taken new transactions, stop trading and reconcile both with support before switching. Never operate both stores together.
