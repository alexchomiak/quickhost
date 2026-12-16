import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {WebStandardStreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import type {FastifyReply, FastifyRequest} from 'fastify';
import {z} from 'zod';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {Transform} from 'node:stream';
import {createAssetDownloader} from './asset-download.ts';
import {buildDeploymentTree, buildPatchedTree, deploymentFiles, deploymentInputs, patchFiles, patchInputs,
  readDeploymentFiles, readFileInputs} from './mcp-files.ts';
import {checkSlug, Problem} from '../../packages/shared/bundle.ts';
import {createMcpOAuth, DEPLOY_SCOPE, FILES_READ_SCOPE, MCP_PATH, READ_SCOPE, RESOURCE_METADATA_PATH} from './mcp-auth.ts';
import type {Access, McpOAuthOptions, McpScope} from './mcp-auth.ts';
import type {Runtime} from './runtime.ts';
import type {App, Store} from './store.ts';

const slugSchema = z.string().min(1).max(63).describe('QuickHost app slug, such as a-birthday-party.');
const revisionSchema = z.uuid().describe('Deployment revision returned by get_app_files or get_app_status.');
const readAnnotations = {readOnlyHint: true, destructiveHint: false, openWorldHint: false};
const deployAnnotations = {readOnlyHint: false, destructiveHint: false, openWorldHint: true};
const security = (scope: McpScope) => ({securitySchemes: [{type: 'oauth2', scopes: [scope]}]});

function failure(message: string, code: string, challenge?: string, details?: Record<string, unknown>): CallToolResult {
  return {
    isError: true,
    content: [{type: 'text', text: message}],
    structuredContent: {error: code, message, ...details},
    ...(challenge ? {_meta: {'mcp/www_authenticate': [challenge]}} : {}),
  };
}

function success(result: Record<string, unknown>): CallToolResult {
  return {content: [{type: 'text', text: JSON.stringify(result)}], structuredContent: result};
}

export function createMcp(options: McpOAuthOptions, origin: string, store: Store, runtime: Runtime,
  present: (app: App) => Record<string, unknown>, smallBodyLimit: number,
  download = createAssetDownloader([new URL(origin).hostname, new URL(options.issuer).hostname])) {
  if (!origin.startsWith('https://')) throw new Error('QuickHost MCP requires an HTTPS management origin.');
  const oauth = createMcpOAuth(options, origin);
  const verified = new WeakMap<FastifyRequest, Access>();
  let largeRequest = false;

  async function prepareBody(req: FastifyRequest, reply: FastifyReply, payload: NodeJS.ReadableStream, management: boolean) {
    const length = req.headers['content-length'];
    if (length !== undefined && Number(length) <= smallBodyLimit) return payload;
    const sameOrigin = !req.headers.origin || ['https://chatgpt.com', origin].includes(req.headers.origin);
    if (management && sameOrigin && req.headers.authorization) {
      const access = await oauth.access(req.headers.authorization);
      verified.set(req, access);
      if (access.status === 'authenticated' && access.scopes.has(DEPLOY_SCOPE) && access.roles.has(DEPLOY_SCOPE)) {
        if (largeRequest) throw new Problem(429, 'mcp_busy', 'Another large MCP request is in progress. Retry shortly.');
        largeRequest = true;
        let released = false;
        const release = () => { if (!released) { largeRequest = false; released = true; } };
        reply.raw.once('close', release);
        reply.raw.once('finish', release);
        return payload;
      }
    }
    const error = () => new Problem(413, 'mcp_body_limit', 'Large MCP requests require the QuickHost deployment role and scope.');
    if (length !== undefined) throw error();
    const limited = Object.assign(new Transform({
      transform(chunk: Buffer, _encoding, done) {
        limited.receivedEncodedLength += chunk.length;
        done(limited.receivedEncodedLength > smallBodyLimit ? error() : null, chunk);
      },
    }), {receivedEncodedLength: 0});
    payload.once('error', (err: Error) => limited.destroy(err));
    return payload.pipe(limited);
  }

  function authorized(access: Access, scope: McpScope, run: () => Record<string, unknown> | Promise<Record<string, unknown>>) {
    return async (): Promise<CallToolResult> => {
      if (access.status === 'unavailable') return failure('Keycloak verification is temporarily unavailable.', 'oauth_unavailable');
      if (access.status !== 'authenticated') {
        return failure('Connect your Keycloak account to use this tool.', 'authentication_required',
          oauth.challenge(scope, 'invalid_token', 'Sign in with Keycloak to continue'));
      }
      if (!access.roles.has(scope)) return failure('Your Keycloak account lacks the QuickHost role for this tool.', 'role_required');
      if (!access.scopes.has(scope)) {
        return failure('Authorize this tool with its QuickHost OAuth scope.', 'insufficient_scope',
          oauth.challenge(scope, 'insufficient_scope', 'Authorize the required QuickHost scope'));
      }
      try { return success(await run()); }
      catch (error) {
        if (error instanceof Problem) return failure(error.message, error.code, undefined, error.details);
        return failure('QuickHost could not complete this operation.', 'internal_error');
      }
    };
  }

  function serverFor(access: Access, cancelled: AbortSignal) {
    const server = new McpServer({name: 'QuickHost', version: '0.1.0'});
    server.registerTool('list_apps', {
      title: 'List QuickHost apps',
      description: 'List hosted applications and their deployment status. Continue with nextAfter when present.',
      inputSchema: {after: slugSchema.optional()},
      annotations: readAnnotations, _meta: security(READ_SCOPE),
    }, ({after}) => authorized(access, READ_SCOPE, () => {
      const records = store.list().filter(app => !after || app.slug > after).slice(0, 51);
      return {apps: records.slice(0, 50).map(summary), nextAfter: records.length > 50 ? records[49].slug : null};
    })());
    server.registerTool('get_app_status', {
      title: 'Get QuickHost app status',
      description: 'Get the active revision, visibility, hostname, and status for one application.',
      inputSchema: {slug: slugSchema}, annotations: readAnnotations, _meta: security(READ_SCOPE),
    }, ({slug}) => authorized(access, READ_SCOPE, () => summary(store.require(checkSlug(slug))))());
    server.registerTool('deploy_app', {
      title: 'Deploy a new app',
      description: 'Deploy a new app from complete build output. Use sourceUrl for downloadable files and signed asset URLs, or attachments for native ChatGPT files saved under assets/. Preserves binary bytes. Maximum 25 MiB per file, 100 MiB total, and 256 files. Set storage:true with api.js to enable persistent SQLite. New apps are private unless the user asks to publish.',
      inputSchema: {slug: slugSchema, ...deploymentInputs, name: z.string().min(1).max(100).optional(),
        visibility: z.enum(['private', 'public']).optional()},
      annotations: deployAnnotations, _meta: {...security(DEPLOY_SCOPE), 'openai/fileParams': ['attachments']},
    }, ({slug, name, visibility, ...input}) => authorized(access, DEPLOY_SCOPE,
      () => deploy(slug, input, true, {visibility: visibility ?? 'private', ...(name ? {name} : {})}, cancelled))());
    server.registerTool('redeploy_app', {
      title: 'Replace an app deployment',
      description: 'Replace a deployment with complete build output, including any signed sourceUrl assets or native ChatGPT attachments. Maximum 25 MiB per file, 100 MiB total, and 256 files. A failed download leaves the active revision intact. Omitted files are removed on success. Set storage:true with api.js to enable SQLite. Visibility and SQLite data are preserved.',
      inputSchema: {slug: slugSchema, ...deploymentInputs},
      annotations: {...deployAnnotations, destructiveHint: true},
      _meta: {...security(DEPLOY_SCOPE), 'openai/fileParams': ['attachments']},
    }, ({slug, ...input}) => authorized(access, DEPLOY_SCOPE, () => deploy(slug, input, false, {}, cancelled))());
    server.registerTool('get_app_files', {
      title: 'Read QuickHost deployment files',
      description: 'List files from the active deployment, or request up to eight paths for bounded UTF-8 contents and binary metadata. List pages hold 50 files. Pass the returned revision with nextAfter as after to continue consistently. Requires the files-read scope and role.',
      inputSchema: {slug: slugSchema, revision: revisionSchema.optional(), ...readFileInputs},
      annotations: readAnnotations, _meta: security(FILES_READ_SCOPE),
    }, ({slug: value, revision, paths, after}) => authorized(access, FILES_READ_SCOPE, () => {
      const slug = checkSlug(value);
      return store.locked(slug, async () => {
        const app = store.requireRevision(slug, revision);
        return {slug, revision: app.revision, ...await readDeploymentFiles(store.tree(app), paths, after)};
      });
    })());
    server.registerTool('patch_app_files', {
      title: 'Edit QuickHost deployment files',
      description: 'Atomically add, replace or remove individual files using the current expectedRevision. Read the current files before retrying a revision conflict. Preserves unlisted files, app settings, backend settings, and SQLite data. Use upsert for UTF-8, Base64, and downloadable sourceUrl files. Use attachments for native ChatGPT files. Up to 256 changes, 25 MiB per added or replaced file, and 100 MiB total output.',
      inputSchema: z.strictObject({slug: slugSchema, expectedRevision: revisionSchema, ...patchInputs}),
      annotations: {...deployAnnotations, destructiveHint: true},
      _meta: {...security(DEPLOY_SCOPE), 'openai/fileParams': ['attachments']},
    }, ({slug: value, expectedRevision, ...input}) => authorized(access, DEPLOY_SCOPE, () => {
      const slug = checkSlug(value);
      const {upsert, remove} = patchFiles(input);
      store.requireRevision(slug, expectedRevision);
      const signal = AbortSignal.any([cancelled, AbortSignal.timeout(90_000)]);
      return store.withWorkspace(async root => {
        const changesRoot = join(root, 'upserts');
        await mkdir(changesRoot, {mode: 0o700});
        await buildDeploymentTree(changesRoot, upsert, download, signal);
        const {app, changes} = await store.patch(slug, expectedRevision, join(root, 'tree'), runtime, signal,
          (source, candidate) => buildPatchedTree(source, changesRoot, candidate, remove, signal));
        return {...summary(app), changed: changes};
      });
    })());
    return server;
  }

  function summary(app: App) {
    const {slug, name, url, status, revision, visibility, deployed, backendEnabled, storageEnabled} = present(app);
    return {slug, name, url, status, revision, visibility, deployed, backendEnabled, storageEnabled};
  }

  async function deploy(value: string, input: Parameters<typeof deploymentFiles>[0], create: boolean,
    config: Record<string, unknown>, cancelled: AbortSignal) {
    const slug = checkSlug(value);
    const files = deploymentFiles(input);
    const backend = input.backend ?? (input.storage === true ? true : undefined);
    const storage = input.storage ?? (backend === false ? false : undefined);
    const settings = {...config, ...(backend !== undefined ? {backend} : {}), ...(storage !== undefined ? {storage} : {})};
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(90_000)]);
    const bundle = await store.stageTree(slug, async root => {
      await buildDeploymentTree(root, files, download, signal);
      return {root};
    });
    try {
      signal.throwIfAborted();
      const app = await store.deploy(slug, {bundle: bundle.bundle, config: settings}, runtime, create, true);
      return summary(app);
    } finally {
      store.discardBundle(bundle.bundle);
    }
  }

  async function handle(req: FastifyRequest, reply: FastifyReply, path: string) {
    if (path === RESOURCE_METADATA_PATH || path === RESOURCE_METADATA_PATH + MCP_PATH) {
      if (req.method === 'GET' || req.method === 'HEAD') return reply.send(oauth.discover);
      return reply.code(405).header('Allow', 'GET, HEAD').send();
    }
    if (req.headers.origin && !['https://chatgpt.com', origin].includes(req.headers.origin)) {
      return reply.code(403).send({error: 'origin_forbidden'});
    }
    if (req.method !== 'POST') return reply.code(405).header('Allow', 'POST').send();
    const access = verified.get(req) ?? await oauth.access(req.headers.authorization);
    if (access.status === 'invalid') {
      return reply.code(401).header('WWW-Authenticate',
        oauth.challenge(READ_SCOPE, 'invalid_token', 'Sign in with Keycloak to continue')).send({error: 'invalid_token'});
    }
    if (access.status === 'unavailable') return reply.code(503).send({error: 'oauth_unavailable'});
    if (access.status === 'authenticated' && access.scopes.has(DEPLOY_SCOPE) && access.roles.has(DEPLOY_SCOPE)) {
      req.raw.socket.setTimeout?.(100_000);
    }

    const headers = new Headers();
    for (const name of ['accept', 'content-type', 'mcp-protocol-version', 'mcp-session-id']) {
      const value = req.headers[name];
      if (typeof value === 'string') headers.set(name, value);
    }
    const request = new Request(origin + MCP_PATH, {method: 'POST', headers});
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, enableJsonResponse: true,
    });
    const lifecycle = new AbortController();
    const disconnect = () => lifecycle.abort();
    reply.raw.once('close', disconnect);
    const server = serverFor(access, lifecycle.signal);
    try {
      await server.connect(transport);
      const response = await transport.handleRequest(request, {parsedBody: req.body});
      for (const [name, value] of response.headers) reply.header(name, value);
      const content = response.body ? await response.text() : undefined;
      return reply.code(response.status).send(content);
    } finally {
      reply.raw.removeListener('close', disconnect);
      await server.close();
    }
  }
  return {handle, prepareBody};
}
