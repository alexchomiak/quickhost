# Backend contract

The bundle requires root `index.html`. A storage-enabled bundle uses a manifest such as:

```json
{"name":"Garden party","slug":"garden-party","visibility":"private","backend":true,"storage":true}
```

Default-export an object keyed by exact method and path, such as `POST /rsvps`. The browser calls that handler at `/api/rsvps`. Return a JSON-serializable value. Handle malformed input explicitly and avoid returning internal errors or private visitor data.

```js
export default {
  "POST /rsvps": async ({ body, db }) => {
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 80 || typeof body?.attending !== "boolean") {
      return { success: false, message: "Enter your name and attendance choice." };
    }
    db.execute("CREATE TABLE IF NOT EXISTS rsvps (name TEXT PRIMARY KEY, attending INTEGER)");
    db.execute("INSERT INTO rsvps VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET attending=excluded.attending",
      [name, body.attending]);
    return { success: true };
  }
};
```

`db.query(sql, params)` returns rows. `db.execute(sql, params)` returns change and inserted-row counts. `db.transaction([{sql, params, op}])` supports a batch of up to 16 operations, with `op: "query"` for rows and the default `execute` for writes. A handler completes its transaction on success. Use bound parameters, small result sets, idempotent schema creation, and SQLite as the source of truth. A fresh JavaScript context is created per request.

The request context also includes `method`, `path`, `query`, and an allowlisted `headers` object. Request bodies are JSON and each response fits within 256 KiB. Application-wide logs are visible to the administrator. Password-protected deployments require a password supplied through the dashboard or `QUICKHOST_APP_PASSWORD` at deploy time.
