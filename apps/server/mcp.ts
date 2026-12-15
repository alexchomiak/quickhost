import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {WebStandardStreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import type {FastifyReply, FastifyRequest} from 'fastify';
import {z} from 'zod';
import yazl from 'yazl';
import {checkSlug, invalid, Problem, safePath} from '../../packages/shared/bundle.ts';
import {createMcpOAuth, DEPLOY_SCOPE, MCP_PATH, READ_SCOPE, RESOURCE_METADATA_PATH} from './mcp-auth.ts';
import type {Access, McpOAuthOptions, McpScope} from './mcp-auth.ts';
import type {Runtime} from './runtime.ts';
import type {App, Store} from './store.ts';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const filesSchema = z.array(z.strictObject({
  path: z.string().min(1).max(512).describe('Relative path in the deployed application, such as index.html or assets/main.js.'),
  content: z.string().max(90000).describe('UTF-8 file text, or standard base64 when encoding is base64.'),
  encoding: z.enum(['utf8', 'base64']).optional(),
})).min(1).max(32).describe('Complete build output with a root index.html. Maximum 32 files and 64 KiB decoded.');
const slugSchema = z.string().min(1).max(63).describe('QuickHost app slug, such as a-birthday-party.');
const readAnnotations = {readOnlyHint: true, destructiveHint: false, openWorldHint: false};
const deployAnnotations = {readOnlyHint: false, destructiveHint: false, openWorldHint: true};
const security = (scope: McpScope) => ({securitySchemes: [{type: 'oauth2', scopes: [scope]}]});

function failure(message: string, code: string, challenge?: string): CallToolResult {
  return {
    isError: true,
    content: [{type: 'text', text: message}],
    structuredContent: {error: code, message},
    ...(challenge ? {_meta: {'mcp/www_authenticate': [challenge]}} : {}),
  };
}

function success(result: Record<string, unknown>): CallToolResult {
  return {content: [{type: 'text', text: JSON.stringify(result)}], structuredContent: result};
}

async function archive(files: z.infer<typeof filesSchema>) {
  const entries = new Map<string, Buffer>();
  let bytes = 0;
  for (const {path, content, encoding} of files) {
    safePath(path, path !== 'api.js' && path !== 'app.json');
    const key = path.normalize('NFC').toLowerCase();
    if (entries.has(key)) throw invalid('File paths must be unique.');
    const data = Buffer.from(content, encoding ?? 'utf8');
    if (encoding === 'base64' && data.toString('base64') !== content) throw invalid('Use standard padded base64 for binary files.');
    bytes += data.length;
    if (bytes > MAX_FILE_BYTES) throw invalid('Use the QuickHost CLI for deployments above 64 KiB.');
    entries.set(key, data);
  }
  if (!files.some(file => file.path === 'index.html')) throw invalid('Include a root index.html.');
  const zip = new yazl.ZipFile();
  for (const file of files) zip.addBuffer(entries.get(file.path.normalize('NFC').toLowerCase())!, file.path);
  zip.end();
  const chunks: Buffer[] = [];
  for await (const chunk of zip.outputStream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

export function createMcp(options: McpOAuthOptions, origin: string, store: Store, runtime: Runtime,
  present: (app: App) => Record<string, unknown>) {
  if (!origin.startsWith('https://')) throw new Error('QuickHost MCP requires an HTTPS management origin.');
  const oauth = createMcpOAuth(options, origin);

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
        if (error instanceof Problem) return failure(error.message, error.code);
        return failure('QuickHost could not complete this operation.', 'internal_error');
      }
    };
  }

  function serverFor(access: Access) {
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
      description: 'Deploy a new QuickHost app from complete, built files. New apps are private by default. Set public visibility only when the user asks to publish.',
      inputSchema: {slug: slugSchema, files: filesSchema, name: z.string().min(1).max(100).optional(),
        visibility: z.enum(['private', 'public']).optional()},
      annotations: deployAnnotations, _meta: security(DEPLOY_SCOPE),
    }, ({slug, files, name, visibility}) => authorized(access, DEPLOY_SCOPE,
      () => deploy(slug, files, true, {visibility: visibility ?? 'private', ...(name ? {name} : {})}))());
    server.registerTool('redeploy_app', {
      title: 'Replace an app deployment',
      description: 'Replace an existing app with a complete set of built files. Omitted files are removed from the active revision. App visibility and SQLite data are preserved.',
      inputSchema: {slug: slugSchema, files: filesSchema},
      annotations: {...deployAnnotations, destructiveHint: true}, _meta: security(DEPLOY_SCOPE),
    }, ({slug, files}) => authorized(access, DEPLOY_SCOPE, () => deploy(slug, files, false, {}))());
    return server;
  }

  function summary(app: App) {
    const {slug, name, url, status, revision, visibility, deployed, backendEnabled, storageEnabled} = present(app);
    return {slug, name, url, status, revision, visibility, deployed, backendEnabled, storageEnabled};
  }

  async function deploy(value: string, files: z.infer<typeof filesSchema>, create: boolean, config: Record<string, unknown>) {
    const slug = checkSlug(value);
    const bundle = await store.stage(await archive(files), slug);
    try {
      const app = await store.deploy(slug, {bundle: bundle.bundle, config}, runtime, create);
      return summary(app);
    } finally {
      store.discardBundle(bundle.bundle);
    }
  }

  return async (req: FastifyRequest, reply: FastifyReply, path: string) => {
    if (path === RESOURCE_METADATA_PATH || path === RESOURCE_METADATA_PATH + MCP_PATH) {
      if (req.method === 'GET' || req.method === 'HEAD') return reply.send(oauth.discover);
      return reply.code(405).header('Allow', 'GET, HEAD').send();
    }
    if (req.headers.origin && !['https://chatgpt.com', origin].includes(req.headers.origin)) {
      return reply.code(403).send({error: 'origin_forbidden'});
    }
    if (req.method !== 'POST') return reply.code(405).header('Allow', 'POST').send();
    const access = await oauth.access(req.headers.authorization);
    if (access.status === 'invalid') {
      return reply.code(401).header('WWW-Authenticate',
        oauth.challenge(READ_SCOPE, 'invalid_token', 'Sign in with Keycloak to continue')).send({error: 'invalid_token'});
    }
    if (access.status === 'unavailable') return reply.code(503).send({error: 'oauth_unavailable'});

    const headers = new Headers();
    for (const name of ['accept', 'content-type', 'mcp-protocol-version', 'mcp-session-id']) {
      const value = req.headers[name];
      if (typeof value === 'string') headers.set(name, value);
    }
    const request = new Request(origin + MCP_PATH, {method: 'POST', headers});
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, enableJsonResponse: true,
    });
    const server = serverFor(access);
    try {
      await server.connect(transport);
      const response = await transport.handleRequest(request, {parsedBody: req.body});
      for (const [name, value] of response.headers) reply.header(name, value);
      const content = response.body ? await response.text() : undefined;
      return reply.code(response.status).send(content);
    } finally {
      await server.close();
    }
  };
}
