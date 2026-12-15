# Connect QuickHost to ChatGPT with Keycloak

QuickHost serves Streamable HTTP on `https://host.chom.es/mcp`. The same QuickHost instance handles MCP and regular deployments. Keycloak issues access tokens and QuickHost verifies them against the realm's public signing keys. MCP is opt-in and requires the QuickHost management origin to use HTTPS.

## Configure Keycloak

Use your existing realm's issuer, for example `https://sso.example.com/realms/home`. Copy the exact issuer from the realm's OpenID Connect discovery document. Its discovery, authorization, token, and signing-key endpoints must be reachable over HTTPS. [Keycloak configuration guide](https://www.keycloak.org/docs/latest/server_admin/index.html)

1. Create an OpenID Connect client with ID `quickhost-mcp` to hold the `quickhost.read` and `quickhost.deploy` **client roles**. Disable its login and service-account flows. Assign the read role to users who may list and inspect apps, and assign the deploy role to users who may deploy or replace them. Assign both roles to your own account if you want both capabilities.
2. Create a second OpenID Connect client with ID `quickhost-chatgpt`. Enable **Client authentication** and **Standard flow**, select **S256** as its PKCE method, and disable direct access grants and service accounts. Use the client secret from this client's **Credentials** tab in ChatGPT.
3. Set **Valid redirect URIs** to the exact URI shown by ChatGPT in the custom server's OAuth settings. Depending on the realm's issuer identification support, ChatGPT can show a stable callback or a connection-specific callback. Use the displayed URI. [OpenAI OAuth callback requirements](https://developers.openai.com/plugins/build/auth)
4. In the `quickhost-chatgpt` client's dedicated client scope, add an **Audience** mapper. Set **Included Custom Audience** to `https://host.chom.es/mcp` and enable **Add to access token**. Use the precise MCP server URL if your hostname differs. The audience mapper binds tokens from this dedicated client to QuickHost, including on Keycloak versions that ignore the incoming OAuth `resource` parameter. [Keycloak audience mappers](https://www.keycloak.org/docs/latest/server_admin/index.html#_audience)
5. Create OpenID Connect client scopes named `quickhost.read` and `quickhost.deploy`, enable **Include in token scope**, and assign them to `quickhost-chatgpt` as optional scopes. Keep the built-in `basic` and `roles` client scopes attached so the access token includes `sub` and client roles. Confirm the appropriate roles appear in `resource_access.quickhost-mcp.roles` on the access token. If you restrict the client's role scope mappings, include the two QuickHost client roles in those mappings.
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

It should advertise `https://host.chom.es/mcp` as its resource, your realm URL under `authorization_servers`, and both QuickHost scopes.

## Connect from ChatGPT

1. Open **Plugins → Add custom MCP server** and enter `https://host.chom.es/mcp` as the server URL.
2. Select **OAuth or no authentication**. The connection can discover tool names and schemas before login. Every application read and deployment requires OAuth.
3. In **Advanced OAuth settings** select the existing or manually configured client. Enter the `quickhost-chatgpt` client ID and secret. Set the desired default scopes, typically `openid quickhost.read quickhost.deploy` for your administrator account. Use an authorization-code client with S256 PKCE.
4. Install the plugin and call the list tool to link your Keycloak account. Confirm the first deployment from the ChatGPT prompt when requested. [OpenAI custom MCP setup](https://developers.openai.com/api/docs/guides/custom-mcp-server)

## Tools and access

| Tool | Required scope and role | Behavior |
| --- | --- | --- |
| `list_apps` | `quickhost.read` | Lists up to 50 apps per call, with a cursor for the next page |
| `get_app_status` | `quickhost.read` | Returns a slug's URL, status, visibility, and active revision |
| `deploy_app` | `quickhost.deploy` | Creates a new deployment. Visibility defaults to private. |
| `redeploy_app` | `quickhost.deploy` | Replaces an existing deployment while preserving access settings and its SQLite database |

Deployment tools take complete output files with a root `index.html`. They accept text and standard padded base64, up to 32 files and 64 KiB decoded per call. Use the QuickHost CLI or dashboard for larger bundles. Use the dashboard for password sharing, deleting apps, managing tokens, and viewing logs.

Roles apply to the QuickHost instance. Give the deploy role only to users who should be allowed to replace deployments on that instance. Keycloak access tokens authorize MCP calls. The QuickHost dashboard and private application URLs continue using their existing administrator sign-in.
