# Connect QuickHost to ChatGPT with Keycloak

QuickHost serves Streamable HTTP on `https://host.chom.es/mcp`. The same QuickHost instance handles MCP and regular deployments. Keycloak issues access tokens and QuickHost verifies them against the realm's public signing keys. MCP is opt-in and requires the QuickHost management origin to use HTTPS.

## Configure Keycloak

Use your existing realm's issuer, for example `https://sso.example.com/realms/home`. Copy the exact issuer from the realm's OpenID Connect discovery document. Its discovery, authorization, token, and signing-key endpoints must be reachable over HTTPS. [Keycloak configuration guide](https://www.keycloak.org/docs/latest/server_admin/index.html)

1. Create an OpenID Connect client with ID `quickhost-mcp` to hold three **client roles**. Disable its login and service-account flows. Assign `quickhost.read` to users who may list apps and check status, `quickhost.files.read` to users who may read deployed files including backend source, and `quickhost.deploy` to users who may deploy, replace, or patch apps.
2. Create a second OpenID Connect client with ID `quickhost-chatgpt`. Enable **Client authentication** and **Standard flow**, select **S256** as its PKCE method, and disable direct access grants and service accounts. Use the client secret from this client's **Credentials** tab in ChatGPT.
3. Set **Valid redirect URIs** to the exact URI shown by ChatGPT in the custom server's OAuth settings. Depending on the realm's issuer identification support, ChatGPT can show a stable callback or a connection-specific callback. Use the displayed URI. [OpenAI OAuth callback requirements](https://developers.openai.com/plugins/build/auth)
4. In the `quickhost-chatgpt` client's dedicated client scope, add an **Audience** mapper. Set **Included Custom Audience** to `https://host.chom.es/mcp` and enable **Add to access token**. Use the precise MCP server URL if your hostname differs. The audience mapper binds tokens from this dedicated client to QuickHost, including on Keycloak versions that ignore the incoming OAuth `resource` parameter. [Keycloak audience mappers](https://www.keycloak.org/docs/latest/server_admin/index.html#_audience)
5. Create OpenID Connect client scopes named `quickhost.read`, `quickhost.files.read`, and `quickhost.deploy`, enable **Include in token scope**, and assign them to `quickhost-chatgpt` as optional scopes. Keep the built-in `basic` and `roles` client scopes attached so the access token includes `sub` and client roles. Confirm the appropriate roles appear in `resource_access.quickhost-mcp.roles` on the access token. If you restrict the client's role scope mappings, include the QuickHost client roles in those mappings.
6. Use the realm's RS256 access token signing algorithm and standard JWT access tokens with the audience, scope and role claims above. Client scope evaluation in Keycloak can show the resulting token without exposing production tokens in chat.

## Enable MCP in QuickHost

Set these on the QuickHost container and recreate it. The client IDs shown are the defaults.

```dotenv
QUICKHOST_MCP_KEYCLOAK_ISSUER=https://sso.example.com/realms/home
QUICKHOST_MCP_KEYCLOAK_CLIENT_ID=quickhost-chatgpt
QUICKHOST_MCP_KEYCLOAK_ROLE_CLIENT_ID=quickhost-mcp
```

Use the same environment fields in an Unraid Docker template. The Keycloak client secret goes in ChatGPT's advanced OAuth settings. QuickHost needs only the issuer and client IDs.

With Nginx Proxy Manager, forward `/mcp` and `/.well-known/oauth-protected-resource/mcp` to the QuickHost management service on the existing HTTPS host. Preserve the Host and Authorization headers. Check the discovery document after restarting.

```sh
curl -fsS https://host.chom.es/.well-known/oauth-protected-resource/mcp
```

It should advertise `https://host.chom.es/mcp` as its resource, your realm URL under `authorization_servers`, and the three QuickHost scopes.

## Connect from ChatGPT

1. Open **Plugins → Add custom MCP server** and enter `https://host.chom.es/mcp` as the server URL.
2. Select **OAuth or no authentication**. The connection can discover tool names and schemas before login. Every application read and deployment requires OAuth.
3. In **Advanced OAuth settings** select the existing or manually configured client. Enter the `quickhost-chatgpt` client ID and secret. Set the desired default scopes, typically `openid quickhost.read quickhost.files.read quickhost.deploy` for your administrator account. Use an authorization-code client with S256 PKCE.
4. Install the plugin and call the list tool to link your Keycloak account. Confirm the first deployment from the ChatGPT prompt when requested. [OpenAI custom MCP setup](https://developers.openai.com/api/docs/guides/custom-mcp-server)

## Tools and access

| Tool | Required scope and role | Behavior |
| --- | --- | --- |
| `list_apps` | `quickhost.read` | Lists up to 50 apps per call, with a cursor for the next page |
| `get_app_status` | `quickhost.read` | Returns a slug's URL, status, visibility, and active revision |
| `deploy_app` | `quickhost.deploy` | Creates a new deployment. Visibility defaults to private. |
| `redeploy_app` | `quickhost.deploy` | Replaces an existing deployment while preserving access settings and its SQLite database |
| `get_app_files` | `quickhost.files.read` | Lists active deployment files or returns selected text contents |
| `patch_app_files` | `quickhost.deploy` | Adds, replaces, or deletes selected files from the active deployment |

### Edit an existing deployment

1. Call `get_app_files` with the slug to list up to 50 files and receive the active `revision`. When `nextAfter` is present, pass it as `after` with the same `revision` to continue.
2. Call `get_app_files` with that revision and up to eight paths to read their contents. The tool can return up to 128 KiB of text per file and 256 KiB per call. Binary and oversized files return metadata with an omission reason. Hidden files, known credential paths, and the deployment manifest are excluded. Authorized users can read root `api.js`.
3. Call `patch_app_files` with the slug, `expectedRevision`, and the individual files to change. Use `upsert` for additions and replacements and `remove` for exact paths to delete. You can also pass ChatGPT attachments. The response includes the new revision and the changed paths. If another deployment finished first, QuickHost returns `revision_conflict` with `currentRevision`. Read the current files again before retrying.

```json
{
  "slug": "photo-page",
  "expectedRevision": "e73e4ea8-dd6a-4b38-8e77-093a3f525ae4",
  "upsert": [
    {"path": "index.html", "content": "<h1>You're invited</h1><img src='assets/photo.png' alt='Photo'>"}
  ]
}
```

A patch keeps the current app settings and unlisted files. Editing the HTML leaves `api.js` and the per-app SQLite database in place. Required files such as the configured entrypoint and enabled backend must pass deployment validation. Use the deployment configuration workflow to change the manifest or app settings. Failed patches leave the active revision in place.

A patch accepts up to 256 changes including attachments and deletions, up to 25 MiB per added or replaced file, and up to 100 MiB across the resulting deployment. The resulting tree can keep up to 1,000 files, including existing files from ZIP deployments.

### Deployment files and ChatGPT attachments

Both deployment tools take complete built output, including a root `index.html`. Each file supports inline UTF-8, padded Base64, or a `sourceUrl` that QuickHost downloads as-is. Use direct HTTP or HTTPS download links, including temporary signed URLs. The asset type comes from its deployment filename. Binaries such as PNG, JPEG, WebP, GIF, SVG, fonts, and videos keep their original bytes.

```json
{
  "slug": "photo-page",
  "files": [
    {"path": "index.html", "content": "<img src='assets/photo.png' alt='Photo'>"},
    {"path": "assets/photo.png", "sourceUrl": "https://cdn.example.com/signed/photo.png"}
  ]
}
```

Deploy, redeploy, and patch support native file inputs. ChatGPT's native file inputs are declared through `openai/fileParams`. Ask ChatGPT to pass the uploaded or generated file in `attachments` when it can expose that file to the tool. It supplies `download_url`, `file_id`, and optionally `file_name` and `mime_type`. Attachments are saved under `assets/`. Supply `attachmentPaths` in attachment order to choose exact paths. A bare file ID, a conversation reference, or a `sandbox:` link requires ChatGPT to supply a downloadable URL first. [ChatGPT native file arguments](https://developers.openai.com/plugins/reference#define-file-inputs)

The limits are 25 MiB per file, 100 MiB of decoded output across the deployment, and 256 files including attachments. Downloads use public addresses and standard HTTP(S) ports. QuickHost rechecks redirects against network restrictions, applies a 25-second file deadline and 90-second deployment deadline, and reports failures by deployment path. The current revision stays live until the replacement is complete and validated.

The MCP JSON envelope allows up to 136 MiB for authenticated deploy callers. Signed URLs usually need only a small JSON body. If using larger inline Base64 payloads behind Nginx Proxy Manager, set `client_max_body_size 136m;` on the management proxy host. For slow transfers, allow at least 100 seconds for upstream responses. Dashboard and CLI ZIP upload limits are separate.

### Enable the backend and SQLite

Include a root `api.js` and set `"storage": true` in the MCP call to enable SQLite. This also enables the JavaScript backend unless you explicitly set `"backend": false`, which conflicts with storage. Set `"backend": true` on its own for handlers without SQLite. An `app.json` manifest can also set both flags. Explicit tool arguments take precedence.

```json
{
  "slug": "notes",
  "storage": true,
  "files": [
    {"path": "index.html", "content": "<h1>Notes</h1>"},
    {"path": "api.js", "content": "export default { 'GET /status': ({db}) => db.query('SELECT 1 AS ready') };"}
  ]
}
```

Redeployments retain the existing SQLite setting when both the call and the manifest omit it. Turning off storage disables access while retaining the database files. Keep `api.js` in the redeployment if storage stays enabled. Check `backendEnabled` and `storageEnabled` in the tool response before reporting success.

Use the dashboard for password sharing, deleting apps, managing tokens, and viewing logs. Refresh the QuickHost plugin in ChatGPT after updating the server to load the new tool schemas. For an existing connection, add and assign the new file-read role and scope in Keycloak, then reconnect in ChatGPT to authorize the scope.

Roles apply to the QuickHost instance. Give the deploy role only to users who should be allowed to replace deployments on that instance. Keycloak access tokens authorize MCP calls. The QuickHost dashboard and private application URLs continue using their existing administrator sign-in.
