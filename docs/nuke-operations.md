# The Nuke: operations

Buying the Nuke (500,000,000 chips, typed `NUKE` confirmation) resets every player's progress. Code: `server/nuke.ts`,
scope lists: `server/nukeScope.ts`.

## What happens
1. Purchase: one transaction inserts an `armed` row in `nuke_events` and debits the buyer (wallet game `nuke`,
   key `nuke:<id>`). A partial unique index allows one live nuke at a time.
2. 20 s countdown for everyone, explosion, then graceful shutdown (all stores flushed), row marked `flushed`, exit 3.
   The platform restarts the instance.
3. Boot, before any store loads: one transaction copies every WIPE table into schema `nuke_backup_<id>` (with a
   `_manifest` of row counts and columns, verified), TRUNCATEs them, marks the row `done`. Any failure rolls back
   (nothing wiped), marks it `failed` and refunds the buyer once (`nuke:refund:<id>`).

Kill switch: set `NUKE_DISABLED=1` on the service to refuse purchases.

## Inspect
`GET /api/admin/nuke` (Bearer ADMIN_GRANT_TOKEN): nukes, restores and the `nuke_*` snapshot schemas.

## Restore a snapshot
`POST /api/admin/nuke/restore` with `{"snapshot": "nuke_backup_<id>", "confirm": "RESTORE"}`.
The server saves and restarts; on boot it copies the current WIPE tables to `nuke_prerestore_<restore id>` (so the restore
can itself be undone by restoring that schema), empties them and refills them from the snapshot in one transaction,
with row counts verified. The result is in `GET /api/admin/nuke` (`restores[].status` = `done` or `failed` + `error`).
The snapshot is taken after the purchase, so a restore brings back the pre-wipe world with the buyer's 500M already
spent.

Snapshots are never deleted automatically. Drop old ones by hand (`DROP SCHEMA nuke_backup_<id> CASCADE`) only when
they are no longer wanted.
