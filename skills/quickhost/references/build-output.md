# Build output and dependencies

QuickHost serves release files directly. Keep the authoring project separate from the deployment directory.

## Browser dependencies

Install dependencies using the project's package manager and locked versions. Run its production build locally. For Vite, the default output is `dist/`. Confirm that `dist/index.html` exists, imported scripts and CSS point to emitted files, and referenced images, videos, and fonts are present. Preserve the emitted directory layout and use hash routing or file-based URLs if there are client-side routes. API calls should use relative `/api/...` URLs.

## Backend dependencies

Write backend code wherever it suits the source project. Bundle all local imports and compatible npm packages into the deployment root's `api.js`. Use ES module output, target modern ECMAScript, and disable splitting. Keep the final output at or below 128 KiB. Use esbuild's metafile or the equivalent bundler report to check that the output has no external imports. QuickHost loads a single module with a default handler object and no package or module resolution at runtime.

```sh
npm ci
npm run build
npx esbuild src/api.ts --bundle --format=esm --platform=browser --target=es2022 \
  --minify --metafile=build-api.json --outfile=dist/api.js
# Include the final app.json in dist/ when using a manifest.
quickhost validate dist --json
quickhost deploy dist --slug chosen-slug --json
```

The `browser` bundler setting helps choose portable packages, but QuickJS provides ECMAScript rather than a browser environment. Backend packages should avoid DOM, Fetch, Web Crypto, Node built-ins, native extensions and runtime imports. Pick pure-JavaScript packages, test initialization and handler behavior inside QuickHost, and keep credentials in your deployment environment.

In the QuickHost repository, `node examples/backend-build/build.mjs` builds a Vite frontend and bundles an npm dependency into `examples/backend-build/dist/api.js`. The build checks for external imports and enforces the backend artifact size.
