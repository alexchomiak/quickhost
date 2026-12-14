# Operations

## Back up

The `/data` volume contains deployment metadata, active app revisions, SQLite databases, and upload staging. Back up your Compose environment or secret separately, using the same protection as your application data. API token digests and active sessions are part of the metadata database.

For a consistent file-level backup, stop QuickHost before copying `/data`. A stopped backup includes the metadata database and any SQLite sidecar files as a set.

With an Unraid bind mount, copy the entire appdata directory while QuickHost is stopped. For the default named volume, use a temporary container with the volume mounted read-only. Substitute your Compose project name if needed.

```sh
docker compose stop quickhost
docker run --rm -v quickhost_quickhost-data:/data:ro \
  -v "$PWD:/backup" alpine tar -C /data -czf /backup/quickhost-data.tgz .
docker compose up -d
```

Protect the archive and verify its contents. It contains app files and private databases.

## Restore

Stop QuickHost and restore into an empty volume or a new appdata directory. Restore ownership to UID/GID `10001:10001`. Mount the restored directory as `/data`, apply your environment and proxy settings, restart, then check `/healthz`, an authenticated dashboard page, and at least one hosted app that uses storage. Cold starts rebuild the bytecode cache on demand.

Redeployments retain each app's database. When deleting a deployment, choose whether to retain or permanently erase the database. If you delete a deployment while retaining its data, recreating the slug reuses that database. Use the purge endpoint or `quickhost delete SLUG --purge-data --yes` to erase it later.
