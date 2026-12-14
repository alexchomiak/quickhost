---
name: quickhost
description: Build, validate, and deploy self-contained websites and small applications to a configured QuickHost instance through its CLI. Use when a user asks to host, publish, or redeploy an application on QuickHost.
---

# Deploy with QuickHost

1. Build the application in the user's workspace. Use static HTML, CSS, and JavaScript when the experience needs no shared state. Add `api.js` for server-side actions and enable SQLite only when state needs to persist across visitors or requests.
2. Assemble the deployable directory. Put `index.html` at its root along with built browser assets and, when needed, `app.json` and `api.js`. For projects with npm dependencies, read [Build output and dependencies](references/build-output.md). For backend or storage work, read [Backend contract](references/backend.md).
3. Test the generated frontend locally. Exercise the important user actions. Test server behavior through a local QuickHost instance when available, since a plain static preview server does not implement `/api`. Verify the actual output with `quickhost validate DIST --json`.
4. Use the configured `QUICKHOST_URL` and `QUICKHOST_TOKEN` or existing CLI login. Never send deployment credentials to hosted code, paste them into prompts, or place them in the bundle. Match visibility to the user's sharing intent. Use private visibility for sensitive content when the user has not requested public sharing.
5. Deploy a new slug with `quickhost deploy DIST --slug SLUG --json`. For a user-authorized update to a known app, use `quickhost update SLUG DIST --json`. An existing slug may already belong to a different app, so check `quickhost info SLUG --json` before overwriting it.
6. Check the result with `quickhost verify SLUG --json`. For a production endpoint, verify that the returned URL is HTTPS. For a protected app, distinguish verifying the sign-in prompt from testing an authenticated session. Return the live URL and explain any access the visitor needs.

If QuickHost configuration is missing, finish the deployable directory and ask for the instance URL or for the user to configure a token through the CLI. If a deploy fails, read the structured API error, correct the bundle, and verify the retry. A successful deployment response and a separate reachability check are required before claiming the app is live.

## Examples

When working in the QuickHost repository, use `examples/countdown` for a static app with nested assets, `examples/birthday-rsvp` for private sharing and persistent form submissions, and `examples/voting` for a small public poll. See [Build output and dependencies](references/build-output.md) for the Vite and npm-backed example.
