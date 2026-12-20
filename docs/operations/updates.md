# Automatic updates

Use the [production release checklist](production-release.md) for Windows signing credentials, automated checks and release sign-off.

The installed customer edition of MasalaPOS checks GitHub for new versions, downloads them in the
background, and installs them when an admin chooses, never in the middle of service. Demo and
development builds do not update themselves; Settings says so.

For ForkFlow 0.7.0, follow the [offline upgrade procedure](forkflow-upgrade.md) before starting MasalaPOS. The two products use separate data locations.

## For the restaurant (admin)

Open **Settings → Help & support → Updates**.

- **Update channel**
  - **Stable** (recommended): full releases only.
  - **Patch**: also hotfix builds as soon as they are released, like a service pack.
    Switching back to Stable keeps the current version until a newer stable release is out; it
    never goes back to an older version.
- **Check now** checks immediately. MasalaPOS also checks a minute after it starts and every six
  hours. Downloads continue in the background while you work; only the changed parts of the app
  are downloaded.
- When the update is downloaded, **Restart & update** appears. It works only when no order is open
  or waiting for payment, because every counter disconnects for about a minute. Windows asks for
  administrator permission, then MasalaPOS reopens on the new version.
- If you don't install it, the update installs the next time MasalaPOS is quit from the tray.

MasalaPOS takes a **pre-update backup** automatically the first time the new version starts
(Settings → Backups lists it). Kitchen displays and counters reconnect on their own.

## For the MasalaPOS team: publishing a release

Releases are published to GitHub Releases on `vaibhavforeal/Restaurant-Billing-System`.

1. Raise `version` in `package.json` (for example `0.8.0` for a release, `0.8.1` for a hotfix).
2. Complete the [production release checklist](production-release.md) through pilot sign-off. Set GH_TOKEN through the build machine's secret store with permission to create releases.
3. Choose the release channel. Both commands rebuild, check the signed files and launch the packaged app before upload.
   - **Stable release**: `npm run release:stable`. It uploads as a **draft**; check it, then publish
     it on GitHub. Restaurants on both channels then receive it.
   - **Patch (hotfix)**: `npm run release:patch`. It is published at once as a **pre-release**,
     which only installations on the Patch channel take. To give it to everyone, edit the release
     on GitHub and clear "Set as a pre-release".

Each release contains the installer, its `.blockmap` (used for small, partial downloads) and
`latest.yml`. Do not rename or remove these files; the updater needs all three.
