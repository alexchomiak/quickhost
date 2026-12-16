import Fastify, {LogController} from 'fastify';
import type {FastifyReply, FastifyRequest} from 'fastify';
import {createReadStream, createWriteStream, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync} from 'node:fs';
import {join, resolve, sep} from 'node:path';
import {isIP} from 'node:net';
import {tmpdir} from 'node:os';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {pipeline} from 'node:stream/promises';
import {backendSource, checkSlug, invalid, isFile, MAX_DATABASE, MAX_UPLOAD, missing,
  object, Problem, safePath, SLUG} from '../../packages/shared/bundle.ts';
import {Auth, passwordHash, passwordMatches} from './auth.ts';
import {listFiles, sourceZip} from './archive.ts';
import {mime, passwordPage, RateLimits, serveFile} from './hosting.ts';
import {exploreDatabase, Runtime} from './runtime.ts';
import {Store} from './store.ts';
import {createMcp} from './mcp.ts';
import {MCP_BODY_LIMIT} from './mcp-files.ts';
import {MCP_PATH, RESOURCE_METADATA_PATH} from './mcp-auth.ts';
import type {McpOAuthOptions} from './mcp-auth.ts';
import type {App} from './store.ts';

const MAX_BODY = 128 * 1024;
const dashboard = fileURLToPath(new URL('../dashboard/dist/', import.meta.url));
const managementCsp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'";

export interface Options {
  domain: string;
  scheme: 'http' | 'https';
  publicPort?: number;
  data: string;
  password: string;
  worker: string;
  cacheSize?: number;
  cacheTtl?: number;
  proxy?: string[];
  logger?: boolean;
  mcp?: McpOAuthOptions;
  mcpDownload?: Parameters<typeof createMcp>[6];
}

function number(value: string | undefined, fallback: number, min: number, max: number) {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Expected an integer from ${min} to ${max}.`);
  return n;
}

function query(raw: URLSearchParams) {
  const entries: Record<string, string | string[]> = Object.create(null);
  for (const [key, value] of raw) {
    if (!Object.hasOwn(entries, key)) entries[key] = value;
    else if (Array.isArray(entries[key])) entries[key].push(value);
    else entries[key] = [entries[key], value];
  }
  return entries;
}

export async function createServer(options: Options) {
  const base = options.domain.toLowerCase().replace(/\.$/, '');
  if (base.length > 253 || !base.split('.').every(label => SLUG.test(label))) throw new Error('Set a valid base domain.');
  if (options.scheme !== 'https' && !(options.scheme === 'http' && base === 'localhost')) {
    throw new Error('Use HTTPS for non-localhost deployments.');
  }
  const adminHash = await passwordHash(options.password);
  const store = new Store(options.data);
  const auth = new Auth(store);
  const runtime = new Runtime(options.worker, options.cacheSize, options.cacheTtl);
  const limits = new RateLimits();
  const app = Fastify({
    logger: options.logger ? {level: 'info'} : false, logController: new LogController({disableRequestLogging: true}),
    bodyLimit: MAX_BODY, forceCloseConnections: 'idle', exposeHeadRoutes: false,
    connectionTimeout: 15000, requestTimeout: 15000, keepAliveTimeout: 5000,
    trustProxy: false,
  });
  app.server.maxConnections = 96;
  app.server.headersTimeout = 10000;
  app.server.requestTimeout = 15000;
  const port = options.publicPort && options.publicPort !== (options.scheme === 'https' ? 443 : 80)
    ? ':' + options.publicPort : '';
  const url = (slug?: string) => `${options.scheme}://${slug ? slug + '.' : ''}${base}${port}`;
  const cookieName = (purpose: string) => `${options.scheme === 'https' ? '__Host-qh' : 'qh-dev'}-${purpose}`;
  const origin = (req: FastifyRequest, slug?: string, allowMissing = false) => {
    const value = req.headers.origin;
    if (value !== url(slug) && !(allowMissing && value === undefined)) {
      throw new Problem(403, 'origin_forbidden', 'This request must come from the same QuickHost origin.');
    }
  };
  const cookie = (req: FastifyRequest, purpose: string) => {
    const prefix = cookieName(purpose) + '=';
    return req.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith(prefix))?.slice(prefix.length);
  };
  const setCookie = (reply: FastifyReply, purpose: string, key: string, life = 36000) => {
    reply.header('Set-Cookie', `${cookieName(purpose)}=${key}; Path=/; Max-Age=${life}; HttpOnly; SameSite=Lax${options.scheme === 'https' ? '; Secure' : ''}`);
  };
  const admin = (req: FastifyRequest) => auth.check(cookie(req, 'admin'), 'admin');
  const safe = (req: FastifyRequest) => req.method === 'GET' || req.method === 'HEAD';
  const checkAuth = (req: FastifyRequest, sessionOnly = false) => {
    const header = req.headers.authorization;
    if (header && !sessionOnly) {
      if (!header.startsWith('Bearer ') || !auth.api(header.slice(7))) {
        throw new Problem(401, 'invalid_token', 'Supply a valid QuickHost API token.');
      }
      origin(req, undefined, true);
    } else {
      if (!admin(req)) throw new Problem(401, 'authentication_required', 'Sign in or supply a QuickHost API token.');
      if (!safe(req)) origin(req);
    }
  };
  const present = ({passwordHash: _password, shareEpoch: _epoch, ...record}: App) => ({...record,
    url: url(record.slug), status: !record.enabled ? 'disabled' : record.revision ? 'deployed' : 'draft',
    backendEnabled: record.backend, storageEnabled: record.storage,
    databaseBytes: store.dbBytes(record.slug), databaseLimit: MAX_DATABASE,
  });
  const mcp = options.mcp ? createMcp(options.mcp, url(), store, runtime, present, MAX_BODY, options.mcpDownload) : undefined;
  const scope = (record: App) => `${record.slug}:${record.shareEpoch}`;
  const client = (req: FastifyRequest) => {
    const ip = req.raw.socket.remoteAddress ?? req.ip;
    const reported = req.headers['x-real-ip'];
    return options.proxy?.includes(ip) && typeof reported === 'string' && isIP(reported) ? reported : ip;
  };
  const target = (req: FastifyRequest) => {
    const raw = req.raw.url ?? req.url;
    if (raw.length > 4096 || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('#')) {
      throw invalid('Invalid request target.');
    }
    const delimiter = raw.indexOf('?');
    const path = delimiter === -1 ? raw : raw.slice(0, delimiter);
    const params = new URLSearchParams(delimiter === -1 ? '' : raw.slice(delimiter + 1));
    if (params.size > 64) throw invalid('Use at most 64 query parameters.');
    return {path, params};
  };
  const host = (req: FastifyRequest) => {
    const values = req.raw.headersDistinct?.host;
    if (values && values.length !== 1) throw invalid('Send exactly one Host header.');
    const value = req.headers.host?.toLowerCase();
    const match = value && /^([a-z0-9.-]+)(?::[0-9]{1,5})?$/.exec(value);
    if (!match) throw invalid('Send a valid Host header.');
    if (match[1] === base) return undefined;
    if (match[1].endsWith('.' + base)) {
      try { return checkSlug(match[1].slice(0, -base.length - 1)); } catch { /* rejected below */ }
    }
    throw missing('Unknown QuickHost hostname.', 'unknown_host');
  };

  app.addContentTypeParser(['application/zip', 'application/octet-stream'],
    {parseAs: 'buffer', bodyLimit: MAX_UPLOAD}, (_request, body, done) => done(null, body));
  app.addContentTypeParser('application/x-www-form-urlencoded', {parseAs: 'string', bodyLimit: 4096},
    (_request, body, done) => done(null, new URLSearchParams(String(body))));
  let uploads = 0;
  let databaseRequests = 0;
  app.addHook('onRequest', async (req, reply) => {
    const slug = host(req);
    const {path} = target(req);
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'no-referrer');
    if (options.scheme === 'https') reply.header('Strict-Transport-Security', 'max-age=31536000');
    if (!slug) reply.header('Content-Security-Policy', managementCsp).header('X-Frame-Options', 'DENY')
      .header('Cross-Origin-Resource-Policy', 'same-origin');
    const content = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (content === 'application/zip' || content === 'application/octet-stream') {
      if (slug || path !== '/api/v1/bundles' || req.method !== 'POST') {
        throw new Problem(415, 'content_type', 'ZIP uploads are supported only at the bundle endpoint.');
      }
      checkAuth(req);
      limits.demand('upload:' + client(req), 10, 60);
      if (uploads >= 2) throw new Problem(429, 'upload_capacity', 'Two uploads are already in progress.');
      uploads++;
      let released = false;
      const release = () => { if (!released) { uploads--; released = true; } };
      reply.raw.once('close', release);
      reply.raw.once('finish', release);
    }
  });

  app.setErrorHandler((error, req, reply) => {
    const problem = error instanceof Problem ? error : error as {statusCode?: number; code?: string; message?: string};
    const status = problem instanceof Problem ? problem.status : problem.statusCode ?? 500;
    if (status >= 500 && !(problem instanceof Problem)) req.log.error(error);
    reply.code(status).type('application/json').send({success: false, error: {
      code: problem instanceof Problem ? problem.code : problem.code ?? 'internal',
      message: status >= 500 && !(problem instanceof Problem) ? 'QuickHost encountered an error.' : problem.message,
    }});
  });

  async function management(req: FastifyRequest, reply: FastifyReply, path: string, params: URLSearchParams) {
    const method = req.method;
    if (path === '/healthz' && safe(req)) {
      store.db.prepare('SELECT 1').get();
      return {status: 'ok'};
    }
    if (mcp && [MCP_PATH, RESOURCE_METADATA_PATH, RESOURCE_METADATA_PATH + MCP_PATH].includes(path)) {
      limits.demand('mcp:' + client(req), 120, 60);
      return mcp.handle(req, reply, path);
    }
    limits.demand('management:' + client(req), 160, 60);
    if (path === '/api/v1/session') {
      if (safe(req)) return {authenticated: admin(req)};
      if (method === 'POST') {
        origin(req);
        limits.demand('login:' + client(req), 8, 300);
        limits.demand('login:global', 24, 300);
        if (!(await passwordMatches(object(req.body).password, adminHash))) {
          throw new Problem(401, 'incorrect_password', 'Incorrect administrator password.');
        }
        auth.revoke(cookie(req, 'admin'));
        setCookie(reply, 'admin', auth.issue('admin'));
        return {success: true};
      }
      if (method === 'DELETE') {
        checkAuth(req, true);
        auth.revoke(cookie(req, 'admin'));
        setCookie(reply, 'admin', '', 0);
        return {success: true};
      }
    }
    if (path.startsWith('/api/v1/')) {
      checkAuth(req, path.startsWith('/api/v1/tokens') || /^\/api\/v1\/apps\/[^/]+\/database$/.test(path));
      return managementApi(req, reply, path.slice(7), params);
    }
    if (path.startsWith('/access/') && method === 'GET') {
      const slug = checkSlug(path.slice(8));
      if (!admin(req)) return reply.redirect('/?access=' + encodeURIComponent(slug), 303);
      const record = store.require(slug);
      if (!record.revision || !record.enabled) throw missing('Application is unavailable.', 'app_unavailable');
      if (record.visibility === 'public') return reply.redirect(url(slug) + '/', 303);
      const grant = auth.issue('grant', scope(record), 60);
      return reply.redirect(url(slug) + '/.quickhost/access?grant=' + grant, 303);
    }
    if (safe(req)) {
      if (path === '/' || path === '/tokens' || /^\/apps\/[a-z0-9-]+$/.test(path)) {
        const index = join(dashboard, 'index.html');
        if (!isFile(index)) throw new Problem(503, 'dashboard_not_built', 'Build the dashboard with npm run build.');
        return serveFile(req, reply, index);
      }
      if (/^\/assets\/[A-Za-z0-9_-]+\.(?:css|js)$/.test(path)) {
        const file = join(dashboard, path.slice(1));
        if (isFile(file)) return serveFile(req, reply, file);
      }
    }
    throw missing('Management route not found.');
  }

  async function managementApi(req: FastifyRequest, reply: FastifyReply, path: string, params: URLSearchParams) {
    const method = req.method;
    if (path === '/tokens' && safe(req)) return {tokens: auth.listTokens()};
    if (path === '/tokens' && method === 'POST') return reply.code(201).send(auth.createToken(object(req.body).name));
    if (/^\/tokens\/[a-f0-9]{16}$/.test(path) && method === 'DELETE') {
      if (!auth.revokeToken(path.slice(8))) throw missing('API token not found.', 'token_not_found');
      return {success: true};
    }
    if (path === '/bundles' && method === 'POST') {
      if (!Buffer.isBuffer(req.body)) throw new Problem(415, 'content_type', 'Send a ZIP as application/zip.');
      return reply.code(201).send({success: true, ...await store.stage(req.body, (params.get('name') ?? '').slice(0, 100))});
    }
    if (path === '/deploy' && method === 'POST') {
      const payload = object(req.body);
      const slug = checkSlug(object(payload.config).slug);
      return reply.code(201).send({success: true, ...present(await store.deploy(slug, payload, runtime, true))});
    }
    if (path === '/apps') {
      if (safe(req)) return {apps: store.list().map(present)};
      if (method === 'POST') return reply.code(201).send({success: true, ...present(await store.create(object(req.body)))});
    }
    const match = /^\/apps\/([^/]+)(?:\/(deploy|status|logs|files|source|icon|database))?$/.exec(path);
    if (!match) throw missing('Management API route not found.');
    const slug = checkSlug(match[1]);
    const action = match[2];
    if (action === 'database') {
      if (method !== 'POST') throw new Problem(405, 'method_not_allowed', 'Send a database operation by POST.');
      const request = object(req.body);
      const op = typeof request.op === 'string' ? request.op : '';
      const writable = ['insert', 'update', 'delete'].includes(op);
      if (!writable && !['tables', 'rows', 'query'].includes(op)) throw invalid('Choose a database operation.');
      if (databaseRequests >= 3) throw new Problem(429, 'database_busy', 'The database explorer is busy. Retry shortly.');
      databaseRequests++;
      try {
        return await store.locked(slug, async () => {
          const record = store.require(slug);
          if (!record.storage) throw missing('SQLite storage is disabled for this application.', 'storage_disabled');
          const path = store.dbPath(slug);
          const initialized = existsSync(path);
          if (!initialized && request.op === 'tables') return {tables: [], nextAfter: null};
          if (!initialized && request.op !== 'query') throw missing('This application has no SQLite tables yet.', 'database_not_initialized');
          const result = await exploreDatabase(initialized ? path : ':memory:', request, writable);
          if (writable) store.log(slug, 'database_edit', {operation: request.op, table: request.table});
          return result;
        });
      } finally {
        databaseRequests--;
      }
    }
    if (method === 'POST' && action === 'deploy') {
      return {success: true, ...present(await store.deploy(slug, object(req.body), runtime, false))};
    }
    if (method === 'PATCH' && !action) return {success: true, ...present(await store.update(slug, object(req.body), runtime))};
    if (method === 'DELETE' && !action) {
      const purge = params.get('purgeData') ?? 'false';
      if (!['true', 'false'].includes(purge)) throw invalid('purgeData must be true or false.');
      return {success: true, ...await store.delete(slug, purge === 'true', runtime)};
    }
    if (!safe(req)) throw new Problem(405, 'method_not_allowed', 'This route does not support the requested method.');
    if (action === 'source') {
      const directory = mkdtempSync(join(tmpdir(), 'quickhost-source-'));
      const file = join(directory, 'app.zip');
      const cleanup = () => rmSync(directory, {recursive: true, force: true});
      try {
        await store.locked(slug, async () => {
          const record = store.require(slug);
          if (!record.revision) throw missing('Deploy the application before downloading source.');
          await pipeline(sourceZip(store.tree(record)), createWriteStream(file, {mode: 0o600}));
        });
        if (req.method === 'HEAD') {
          const response = serveFile(req, reply.header('Content-Disposition', `attachment; filename="${slug}.zip"`), file);
          cleanup();
          return response;
        }
        const stream = createReadStream(file);
        stream.once('close', cleanup);
        return reply.type('application/zip').header('Content-Disposition', `attachment; filename="${slug}.zip"`).send(stream);
      } catch (error) { cleanup(); throw error; }
    }
    const record = store.require(slug);
    if (action === 'logs') return {logs: store.logs(slug)};
    if (action === 'files') return {files: record.revision ? listFiles(store.tree(record)) : []};
    if (action === 'status') {
      const {slug, url, status, revision, deployed} = present(record);
      return {slug, url, status, revision, deployed};
    }
    if (action === 'icon') {
      const file = record.revision && record.icon ? join(store.tree(record), record.icon) : '';
      if (!file || !isFile(file) || !/^image\/(?:png|jpeg|webp|avif|gif|x-icon)$/.test(mime(file))) throw missing('Preview icon unavailable.');
      return serveFile(req, reply, file);
    }
    return present(record);
  }

  async function hosted(req: FastifyRequest, reply: FastifyReply, slug: string, requestPath: string, params: URLSearchParams) {
    let path: string;
    try { path = decodeURIComponent(requestPath); } catch { throw invalid('Invalid URL encoding.'); }
    const isApi = path === '/api' || path.startsWith('/api/');
    const record = store.require(slug);
    if (!record.enabled || !record.revision) throw missing('Application is unavailable.', 'app_unavailable');
    if (path === '/.quickhost/access' && req.method === 'GET') {
      if (!auth.check(params.get('grant') ?? undefined, 'grant', scope(record), true)) {
        throw new Problem(403, 'invalid_grant', 'The access link expired. Open the application again.');
      }
      setCookie(reply, 'share', auth.issue('share', scope(record)));
      return reply.redirect('/', 303);
    }
    if (path === '/.quickhost/unlock' && req.method === 'POST') {
      origin(req, slug);
      if (record.visibility !== 'password-protected') throw missing('Password sign-in is unavailable.');
      limits.demand('unlock:' + client(req), 10, 300);
      limits.demand('unlock-app:' + slug, 30, 300);
      if (!(req.body instanceof URLSearchParams)) throw invalid('Use the application password form.');
      if (await passwordMatches(req.body.get('password'), record.passwordHash)) {
        setCookie(reply, 'share', auth.issue('share', scope(record)));
        return reply.redirect('/', 303);
      }
      return lockedPage(reply, record, true);
    }
    if (record.visibility !== 'public' && !auth.check(cookie(req, 'share'), 'share', scope(record))) {
      if (isApi || !safe(req)) throw new Problem(401, 'app_authentication_required', 'Open the application to authenticate.');
      if (record.visibility === 'private') return reply.redirect(url() + '/access/' + slug, 303);
      return lockedPage(reply, record);
    }
    if (isApi) {
      if (!safe(req)) origin(req, slug, true);
      if (req.body !== undefined && req.headers['content-type']?.split(';')[0] !== 'application/json') {
        throw new Problem(415, 'content_type', 'Backend request bodies must be JSON.');
      }
      limits.demand(`backend:${slug}:${client(req)}`, 50, 60);
      limits.demand('backend:global', 240, 60);
      return store.locked(slug, async () => {
        const current = store.require(slug);
        if (!current.enabled || current.revision !== record.revision || current.shareEpoch !== record.shareEpoch) {
          throw new Problem(409, 'deployment_changed', 'The application changed. Retry the request.');
        }
        if (!current.backend) throw missing('Application backend is disabled.', 'backend_disabled');
        const method = req.method === 'HEAD' ? 'GET' : req.method;
        const route = path.slice(4) || '/';
        try {
          const {response, messages} = await runtime.run(slug, current.revision!, backendSource(store.tree(current)),
            method + ' ' + route, {method, path: route, body: req.body ?? null, query: query(params),
              headers: {accept: req.headers.accept, 'content-type': req.headers['content-type']}},
            current.storage ? store.dbPath(slug) : undefined);
          if (response.missing) throw missing('No handler matches that method and path.', 'handler_not_found');
          if (!Object.hasOwn(response, 'result')) {
            const code = response.error === 'backend_timeout' ? 'backend_timeout' : 'backend_failure';
            store.log(slug, 'backend_error', {method, path: route, code, message: response.detail});
            throw new Problem(code === 'backend_timeout' ? 504 : 500, code, 'The application backend could not complete the request.');
          }
          store.log(slug, 'backend', {method, path: route, messages});
          return reply.type('application/json').send(JSON.stringify(response.result));
        } catch (error) {
          if (error instanceof Problem && error.status >= 500 && !['backend_timeout', 'backend_failure'].includes(error.code)) {
            store.log(slug, 'backend_error', {method, path: route, code: error.code});
          }
          throw error;
        }
      });
    }
    if (!safe(req)) throw new Problem(405, 'method_not_allowed', 'Static files support GET and HEAD.');
    const tree = store.tree(record);
    let file: string;
    try {
      const relative = safePath(path === '/' ? record.entrypoint : path.slice(1).replace(/\/$/, ''), true);
      file = join(tree, relative);
      if (path.endsWith('/') && lstatSync(file, {throwIfNoEntry: false})?.isDirectory()) file = join(file, 'index.html');
      if (!isFile(file) || !realpathSync(file).startsWith(realpathSync(tree) + sep)) throw new Error('Missing file.');
    } catch { throw missing('Application file not found.', 'asset_not_found'); }
    return serveFile(req, reply, file, true);
  }

  function lockedPage(reply: FastifyReply, record: App, wrong = false) {
    return reply.code(wrong ? 401 : 200).type('text/html; charset=utf-8')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
      .send(passwordPage(record.name, wrong));
  }

  async function route(req: FastifyRequest, reply: FastifyReply) {
    const slug = host(req);
    const {path, params} = target(req);
    return slug ? hosted(req, reply, slug, path, params) : management(req, reply, path, params);
  }
  if (mcp) app.post(MCP_PATH, {
    bodyLimit: MCP_BODY_LIMIT,
    preParsing: (req, reply, payload) => mcp.prepareBody(req, reply, payload, !host(req)),
  }, route);
  app.all('/', route);
  app.all('/*', route);
  app.addHook('onClose', async () => { runtime.close(); store.db.close(); });
  return app;
}

async function main() {
  process.umask(0o077);
  const domain = process.env.QUICKHOST_BASE_DOMAIN ?? 'localhost';
  const scheme = process.env.QUICKHOST_SCHEME ?? (domain === 'localhost' ? 'http' : 'https');
  if (scheme !== 'http' && scheme !== 'https') throw new Error('QUICKHOST_SCHEME must be http or https.');
  const port = number(process.env.QUICKHOST_PORT, 8080, 1, 65535);
  const passwordFile = process.env.QUICKHOST_ADMIN_PASSWORD_FILE;
  const password = passwordFile ? readFileSync(passwordFile, 'utf8').trimEnd() : process.env.QUICKHOST_ADMIN_PASSWORD ?? '';
  const issuer = process.env.QUICKHOST_MCP_KEYCLOAK_ISSUER;
  const app = await createServer({domain, scheme, password,
    mcp: issuer ? {issuer, clientId: process.env.QUICKHOST_MCP_KEYCLOAK_CLIENT_ID || 'quickhost-chatgpt',
      roleClientId: process.env.QUICKHOST_MCP_KEYCLOAK_ROLE_CLIENT_ID || 'quickhost-mcp'} : undefined,
    publicPort: number(process.env.QUICKHOST_PUBLIC_PORT || undefined, scheme === 'http' ? port : 443, 1, 65535),
    data: process.env.QUICKHOST_DATA ?? './data', worker: process.env.QUICKHOST_WORKER ?? './build/quickhost-worker',
    cacheSize: number(process.env.QUICKHOST_CACHE_SIZE, 16, 1, 128),
    cacheTtl: number(process.env.QUICKHOST_CACHE_TTL, 300, 1, 86400),
    proxy: (process.env.QUICKHOST_TRUSTED_PROXIES ?? '').split(',').map(value => value.trim()).filter(Boolean),
    logger: true,
  });
  for (const name of ['SIGINT', 'SIGTERM'] as const) process.once(name, () => {
    void app.close().catch(error => { console.error(error); process.exitCode = 1; });
  });
  await app.listen({port, host: process.env.QUICKHOST_BIND ?? '127.0.0.1'});
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error('QuickHost startup failed:', (error as Error).message); process.exitCode = 1; });
}
