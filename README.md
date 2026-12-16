# QuickHost

QuickHost hosts small, prebuilt web apps from a single container. Drop in a folder or ZIP, or deploy it with the CLI. Each app gets its own hostname and can optionally expose JavaScript handlers backed by its own SQLite database.

For SQLite-enabled apps, the dashboard’s **Database** tab lists tables and lets administrators browse, add, edit, and delete rows. The SQL console runs read-only queries against the selected app’s database.

The management server uses Node.js, Fastify, and SQLite. The dashboard uses React, TypeScript, and Vite. QuickJS executes uploaded backend modules in a sandboxed child process.

## Start locally with Docker Compose

```sh
cp .env.example .env
# Edit .env and set a strong, unique QUICKHOST_ADMIN_PASSWORD.
docker compose up --build -d
docker compose ps
```

Open [http://localhost:8080](http://localhost:8080). Sign in with the password from `.env` and deploy the directory `examples/countdown`. Its local URL is [http://countdown.localhost:8080](http://countdown.localhost:8080). Chromium resolves `*.localhost` internally. For other clients, send the app's `Host` header to loopback.

```sh
curl -H 'Host: countdown.localhost:8080' http://127.0.0.1:8080/
curl http://localhost:8080/healthz
```

Use the Docker port variables together when changing the public local port. Set `QUICKHOST_HOST_PORT` and `QUICKHOST_PUBLIC_PORT` to the same number.

## Publish to Docker Hub

Create a Docker Hub repository named `quickhost` under your Docker Hub username. Choose public or private visibility based on who should be able to pull the image. In your GitHub repository, open **Settings → Secrets and variables → Actions** and add these values before pushing the workflow to `main`. [GitHub Docker publishing guide](https://docs.github.com/en/actions/tutorials/publish-packages/publish-docker-images)

| Kind | Name | Value |
| --- | --- | --- |
| Repository secret | `DOCKERHUB_USERNAME` | Your Docker Hub username |
| Repository secret | `DOCKERHUB_TOKEN` | A Docker Hub personal access token with **Repo Read & Write** access |

Create the token in Docker Home under **Account settings → Personal access tokens**. Keep the QuickHost administrator password in your Unraid or Compose runtime configuration. [Docker Hub token permissions](https://docs.docker.com/security/access-tokens/reference/)

[Publish Docker image](.github/workflows/publish-docker.yml) builds the root Dockerfile for `linux/amd64` on pushes to `main`. You can also choose **Actions → Publish Docker image → Run workflow** on `main`. Each successful run updates `<username>/quickhost:latest` and publishes a tag of the form `<username>/quickhost:sha-<full-commit-sha>`. You can use either tag as the Unraid image. Private Docker Hub images require registry credentials on Unraid to pull.

## Run on Unraid

1. Enable Docker on Unraid. Unraid supports running a custom image from its Docker UI. For Compose workflows, install a Compose plugin or use another Docker host with Docker Compose. [Unraid Docker overview](https://docs.unraid.net/unraid-os/using-unraid-to/run-docker-containers/overview/)
2. Create DNS records for `host.chom.es` and `*.host.chom.es` pointing to the public IP or ingress name of Nginx Proxy Manager. Route inbound HTTPS to NPM. If your ISP uses CGNAT or blocks inbound traffic, use an ingress that can reach NPM from outside.
3. In NPM, request a DNS-challenge certificate with both `host.chom.es` and `*.host.chom.es` as names. Give the DNS challenge credential only the permissions it needs. [NPM DNS challenge providers](https://nginxproxymanager.com/certbot/)
4. Create an NPM Proxy Host with both domain names and the certificate. Forward HTTP to QuickHost on its private Docker network at port 8080, or to the Unraid LAN address and the private host port. Preserve the original `Host` header, enable Force SSL, and set `client_max_body_size 32m;` in Advanced. If using separate proxy entries for the two names, set the limit on the management entry. [NPM setup](https://nginxproxymanager.com/setup/)
5. Configure QuickHost as shown below. With a shared Docker network, attach NPM and QuickHost to the same network and forward to the QuickHost service name. With a published port, bind it to the LAN address NPM can reach and restrict access to the proxy. Set `QUICKHOST_TRUSTED_PROXIES` only for exact proxy IPs that overwrite `X-Real-IP`; otherwise QuickHost rate limits by peer address.
6. For an Unraid template, build the image and configure an appdata mapping such as `/mnt/user/appdata/quickhost:/data`. Give the container's UID/GID `10001:10001` write access. With Compose, the included named volume works as-is, or replace the volume mapping with the appdata bind mount. [Unraid volume mappings](https://docs.unraid.net/go/docker-management/)

```dotenv
QUICKHOST_BASE_DOMAIN=host.chom.es
QUICKHOST_SCHEME=https
QUICKHOST_PUBLIC_PORT=443
QUICKHOST_ADMIN_PASSWORD=replace-with-a-strong-unique-password
```

Start with `docker compose up --build -d`. Verify `https://host.chom.es/healthz`, sign in, then deploy a test application and open its wildcard URL. Individual apps reuse the wildcard route and certificate.

The server supports `QUICKHOST_ADMIN_PASSWORD_FILE` as an alternative to the environment variable. Pass that variable and mount the file when using a custom Compose file or an Unraid template.

## Connect to ChatGPT

QuickHost can expose an MCP endpoint for listing apps, checking deployment status, deploying new apps, and redeploying existing ones. See [Connect QuickHost to ChatGPT with Keycloak](docs/mcp.md) for the OAuth client, roles, and container settings.

## Host an application

The deployed directory needs an `index.html` at its root. Include any generated JavaScript, CSS, images, fonts, or other assets. HTML nested at `guide/index.html` is served at `/guide/`. Use relative URLs for local assets and `/api/...` for same-origin backend requests. Frontend routers that rely on history paths need matching output files or hash routing.

An optional `app.json` sets defaults.

```json
{
  "name": "Birthday RSVP",
  "slug": "birthday-rsvp",
  "description": "Birthday invitation",
  "version": "1.0.0",
  "entrypoint": "index.html",
  "icon": "assets/icon.png",
  "visibility": "private",
  "backend": true,
  "storage": true
}
```

The default visibility is public. Set `password-protected` with an application password or `private` for administrator access. The dashboard's Preview action opens a protected app through a short-lived administrator grant. Deployments are immutable revisions. The platform switches the active revision after validation succeeds, and a failed redeployment leaves the previous revision active. Assets and runtime configuration are downloadable from the dashboard's Files tab.

QuickHost accepts ZIP archives up to 32 MiB, with at most 1,000 entries and 64 MiB of extracted content. Use a clean deployment directory and keep credentials, source maps containing sensitive source, and unrelated project files out of the bundle.

## Backends and dependencies

Place a single ES module at `api.js` with a default object keyed by `METHOD /path`. A handler receives `{method, path, query, headers, body, db}` and returns JSON. Handler errors surface as API errors and details appear in the authenticated dashboard logs. Only the Accept and Content-Type headers are provided to handlers.

```js
export default {
  "GET /message": async ({ query }) => ({ message: `Hello ${query.name ?? "friend"}` }),
  "POST /vote": ({ body, db }) => {
    db.execute("CREATE TABLE IF NOT EXISTS votes (choice TEXT)");
    db.execute("INSERT INTO votes VALUES (?)", [body.choice]);
    return { success: true };
  }
};
```

Call those handlers at `/api/message` and `/api/vote`. For storage-enabled apps, `db.query(sql, params)` returns rows and `db.execute(sql, params)` returns `{changes, lastInsertId}`. `db.transaction([{sql, params, op}])` runs an atomic batch and returns an array of results. The optional `op` is `execute` by default or `query` for rows. QuickHost also wraps the handler's storage work in a transaction and commits when the handler returns successfully. Idempotent SQL such as `CREATE TABLE IF NOT EXISTS` works for initialization.

Build frontend projects locally using their normal toolchain. Deploy the output folder, such as Vite's `dist/`, containing the root HTML and all referenced chunks. Bundle backend imports locally into `dist/api.js`, as ESM, without code splitting or external imports. The QuickJS contract supports pure JavaScript dependencies that only need ECMAScript globals and the provided context. Node built-ins, native addons, DOM APIs, and network APIs are outside that contract.

```sh
npx esbuild src/api.ts --bundle --format=esm --platform=browser --target=es2022 \
  --minify --outfile=dist/api.js
quickhost validate dist --json
```

Run `node examples/backend-build/build.mjs` after `npm ci` for a working Vite frontend and an esbuild backend that bundles an npm dependency. The other examples work without a build step.

## CLI and skill

Create an API token in the dashboard under **API tokens**. Tokens are revocable and can authenticate management operations other than administrator sign-in and token administration.

Build an installable CLI archive for a separate machine or agent environment.

```sh
npm ci
npm pack -w @quickhost/cli
npm install -g ./quickhost-cli-0.1.0.tgz
```

The CLI requires Node.js 22 or later. Set `QUICKHOST_URL` and supply `QUICKHOST_TOKEN` through the environment or CLI sign-in.

```sh
export QUICKHOST_URL=https://host.chom.es
quickhost login
quickhost deploy ./examples/countdown --json
quickhost verify countdown --json
quickhost list
quickhost info countdown
quickhost logs countdown
quickhost update countdown ./examples/countdown
quickhost delete countdown
```

`quickhost delete --yes` is available for automation. Add `--purge-data` when you intend to permanently erase the retained SQLite data. Without that flag, deploying the same slug again reuses the retained database. `quickhost verify` checks the live endpoint and reports an authentication prompt for protected apps.

The repository includes a Codex-compatible [QuickHost skill](skills/quickhost/SKILL.md) with build and deployment guidance. Copy the whole `skills/quickhost` directory into the agent's skills directory to use it outside the repository.

The [OpenAPI description](docs/openapi.json) covers the management API under `/api/v1`. Stage a ZIP with `POST /bundles`, then use `POST /deploy` for a new application or `POST /apps/{slug}/deploy` for an existing one. The structured success response includes the application URL, active status, revision, and backend/storage flags.

## Develop and test

```sh
# Node 24.22+ and a C compiler. On Linux, install libseccomp development headers.
npm ci
runtime/fetch.sh
npm run build
npm run typecheck
npm test
QUICKHOST_ADMIN_PASSWORD='your-local-test-password' npm start
```

The macOS worker needs to start outside an existing sandbox that blocks its ability to apply its own deny profile. Linux is the production container target. The tests exercise Fastify routes and use the actual QuickJS worker when built.

[Security model and limits](docs/security.md) · [Back up and restore](docs/operations.md)
