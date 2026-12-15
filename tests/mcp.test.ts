import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import type {IncomingMessage} from 'node:http';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {exportJWK, generateKeyPair, SignJWT} from 'jose';
import {createServer} from '../apps/server/index.ts';
import {createAssetDownloader} from '../apps/server/asset-download.ts';

const host = 'host.example.test';
const origin = 'https://' + host;
const issuer = 'https://sso.example.test/realms/myrealm';
const roleClientId = 'quickhost-mcp';
const clientId = 'quickhost-chatgpt';
const read = 'quickhost.read';
const deploy = 'quickhost.deploy';
const worker = resolve(process.env.QUICKHOST_WORKER ?? 'build/quickhost-worker');
const config = {domain: host, scheme: 'https' as const, password: 'a test administrator password', worker};

test('MCP discovery, Keycloak authorization, deployment, and redeployment', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'quickhost-mcp-test-'));
  const {publicKey, privateKey} = await generateKeyPair('RS256');
  const jwk = {...await exportJWK(publicKey), kid: 'keycloak-test'};
  let keyRequests = 0;
  const fetchJwks: typeof fetch = async input => {
    assert.equal(String(input), issuer + '/protocol/openid-connect/certs');
    keyRequests++;
    return Response.json({keys: [jwk]});
  };
  const binary = Buffer.from([137, 80, 78, 71, 0, 255, 3, 12]);
  const mcpDownload = createAssetDownloader([], async () => [{address: '93.184.215.14', family: 4}],
    async url => Object.assign(Readable.from([binary]), {
      statusCode: url.pathname === '/expired' ? 403 : 200,
      headers: {'content-length': String(binary.length)},
    }) as unknown as IncomingMessage);
  const server = await createServer({...config, data: dir, mcp: {issuer, clientId, roleClientId, fetchJwks}, mcpDownload});
  t.after(async () => { await server.close(); rmSync(dir, {recursive: true, force: true}); });

  const token = (scopes: string[], roles: string[], extra: Record<string, unknown> = {}) => new SignJWT({
    iss: issuer, aud: origin + '/mcp', sub: 'test-user', typ: 'Bearer', azp: clientId,
    iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 120,
    scope: scopes.join(' '), resource_access: {[roleClientId]: {roles}}, ...extra,
  }).setProtectedHeader({alg: 'RS256', kid: 'keycloak-test'}).sign(privateKey);

  const rpc = (method: string, params: object = {}, bearer?: string) => server.inject({
    method: 'POST', url: '/mcp',
    headers: {host, accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      ...(bearer ? {authorization: 'Bearer ' + bearer} : {})},
    payload: {jsonrpc: '2.0', id: 1, method, params},
  });
  const call = (name: string, args: object, bearer?: string) => rpc('tools/call', {name, arguments: args}, bearer);

  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const discovery = await server.inject({url: path, headers: {host}});
    assert.equal(discovery.statusCode, 200, discovery.body);
    assert.deepEqual(discovery.json(), {
      resource: origin + '/mcp', authorization_servers: [issuer], scopes_supported: [read, deploy],
      bearer_methods_supported: ['header'],
    });
  }
  const subdomain = await server.inject({url: '/.well-known/oauth-protected-resource/mcp', headers: {host: 'app.' + host}});
  assert.equal(subdomain.statusCode, 404);
  const initialize = await rpc('initialize', {protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: {name: 'test', version: '1.0.0'}});
  assert.equal(initialize.statusCode, 200, initialize.body);
  assert.equal(initialize.json().result.serverInfo.name, 'QuickHost');
  const list = (await rpc('tools/list')).json().result.tools;
  assert.deepEqual(list.map((tool: {name: string}) => tool.name), ['list_apps', 'get_app_status', 'deploy_app', 'redeploy_app']);
  assert.deepEqual(list[2]._meta.securitySchemes, [{type: 'oauth2', scopes: [deploy]}]);
  assert.equal(list[3].annotations.destructiveHint, true);
  for (const tool of list.slice(2)) {
    assert.deepEqual(tool._meta['openai/fileParams'], ['attachments']);
    const attachment = tool.inputSchema.properties.attachments.items;
    assert.deepEqual(Object.keys(attachment.properties).sort(), ['download_url', 'file_id', 'file_name', 'mime_type']);
    assert.deepEqual([...attachment.required].sort(), ['download_url', 'file_id']);
    assert.equal(tool.inputSchema.properties.files.maxItems, 256);
  }
  assert.equal(keyRequests, 0);

  const blind = (await call('list_apps', {})).json().result;
  assert.equal(blind.isError, true);
  assert.match(blind._meta['mcp/www_authenticate'][0], /oauth-protected-resource\/mcp/);
  const files = [{path: 'index.html', content: '<h1>MCP hello</h1>'}];
  const reader = await token([read, deploy], [read]);
  assert.deepEqual((await call('list_apps', {}, reader)).json().result.structuredContent.apps, []);
  assert.equal((await call('deploy_app', {slug: 'demo', files}, reader)).json().result.structuredContent.error, 'role_required');
  const scopeFailure = (await call('deploy_app', {slug: 'demo', files}, await token([read], [read, deploy]))).json().result;
  assert.equal(scopeFailure.structuredContent.error, 'insufficient_scope');
  assert.match(scopeFailure._meta['mcp/www_authenticate'][0], /scope="quickhost.deploy"/);

  for (const extra of [{aud: 'wrong-audience'}, {iss: issuer + '-wrong'}, {typ: 'ID'}, {azp: 'another-client'},
    {exp: Math.floor(Date.now() / 1000) - 60}]) {
    const bad = await call('list_apps', {}, await token([read], [read], extra));
    assert.equal(bad.statusCode, 401, bad.body);
    assert.match(String(bad.headers['www-authenticate']), /invalid_token/);
  }
  const {privateKey: wrongKey} = await generateKeyPair('RS256');
  const forged = await new SignJWT({sub: 'test-user', scope: read})
    .setProtectedHeader({alg: 'RS256', kid: 'keycloak-test'}).sign(wrongKey);
  assert.equal((await call('list_apps', {}, forged)).statusCode, 401);
  assert.equal(keyRequests, 1, 'the verifier should cache the realm public key');
  const writer = await token([read, deploy], [read, deploy]);
  const invalidOrigin = await server.inject({method: 'POST', url: '/mcp', headers: {host, origin: 'https://app.' + host},
    payload: {jsonrpc: '2.0', id: 1, method: 'tools/list'}});
  assert.equal(invalidOrigin.statusCode, 403);

  const privateApp = (await call('deploy_app', {slug: 'private-demo', files}, writer)).json().result.structuredContent;
  assert.equal(privateApp.visibility, 'private');
  assert.equal(privateApp.status, 'deployed');
  assert.equal((await server.inject({url: '/', headers: {host: 'private-demo.' + host}})).statusCode, 303);

  const malformed = (await call('deploy_app', {slug: 'demo', files: [...files, {path: '../outside', content: 'unsafe'}]}, writer))
    .json().result;
  assert.equal(malformed.structuredContent.error, 'invalid_input');
  const publicRequest = {slug: 'demo', files: [...files, {path: 'sample.png', content: 'AQID', encoding: 'base64'}],
    visibility: 'public'};
  const publicResult = (await call('deploy_app', publicRequest, writer)).json().result.structuredContent;
  assert.equal(publicResult.url, 'https://demo.' + host);
  assert.equal((await server.inject({url: '/', headers: {host: 'demo.' + host}})).body, '<h1>MCP hello</h1>');
  const duplicate = (await call('deploy_app', publicRequest, writer)).json().result.structuredContent;
  assert.equal(duplicate.error, 'slug_taken');
  const failed = (await call('redeploy_app', {slug: 'demo', files: [{path: 'index.html', content: 'replacement'},
    {path: 'app.json', content: '{"entrypoint":"missing.html"}'}]}, writer)).json().result.structuredContent;
  assert.equal(failed.error, 'invalid_input');
  assert.equal((await server.inject({url: '/', headers: {host: 'demo.' + host}})).body, '<h1>MCP hello</h1>');

  const brokenAsset = (await call('redeploy_app', {slug: 'demo', files: [...files,
    {path: 'assets/expired.png', sourceUrl: 'https://cdn.example.test/expired?secret=do-not-return'}]}, writer))
    .json().result.structuredContent;
  assert.equal(brokenAsset.error, 'asset_download_failed');
  assert.match(brokenAsset.message, /assets\/expired\.png.*403/);
  assert.doesNotMatch(brokenAsset.message, /do-not-return/);
  assert.equal((await call('get_app_status', {slug: 'demo'}, reader)).json().result.structuredContent.revision, publicResult.revision);

  const replacement = (await call('redeploy_app', {slug: 'demo',
    files: [{path: 'index.html', content: 'replacement'},
      {path: 'assets/remote.png', sourceUrl: 'https://cdn.example.test/signed?token=example'}],
    attachments: [{file_id: 'file_example', download_url: 'https://cdn.example.test/attachment', file_name: 'chatgpt.png'}],
  }, writer))
    .json().result.structuredContent;
  assert.equal(replacement.visibility, 'public');
  assert.notEqual(replacement.revision, publicResult.revision);
  assert.equal((await server.inject({url: '/', headers: {host: 'demo.' + host}})).body, 'replacement');
  for (const path of ['/assets/remote.png', '/assets/chatgpt.png']) {
    const asset = await server.inject({url: path, headers: {host: 'demo.' + host}});
    assert.equal(asset.statusCode, 200, asset.body);
    assert.deepEqual(asset.rawPayload, binary);
  }
  const largeFiles = [{path: 'index.html', content: 'large sample'},
    {path: 'assets/large.bin', content: Buffer.alloc(160 * 1024, 7).toString('base64'), encoding: 'base64'}];
  assert.equal((await call('deploy_app', {slug: 'large', files: largeFiles})).statusCode, 413);
  assert.equal((await call('deploy_app', {slug: 'large', files: largeFiles}, reader)).statusCode, 413);
  const large = await call('deploy_app', {slug: 'large', files: largeFiles, visibility: 'public'}, writer);
  assert.equal(large.statusCode, 200, large.body);
  assert.equal(large.json().result.structuredContent.status, 'deployed');
  assert.deepEqual((await server.inject({url:'/assets/large.bin', headers:{host:'large.' + host}})).rawPayload,
    Buffer.alloc(160 * 1024, 7));
  assert.deepEqual((await call('get_app_status', {slug: 'demo'}, reader)).json().result.structuredContent, replacement);
  assert.equal((await server.inject({url: '/api/v1/apps', headers: {host, authorization: 'Bearer ' + writer}})).statusCode, 401);

  await t.test('SQLite is enabled explicitly and remains available after an MCP redeploy',
    {skip: !existsSync(worker) ? 'Build the QuickJS worker first.' : false}, async () => {
      const api = {
        path: 'api.js', content: `export default {
          'POST /add': ({db}) => {
            db.execute('CREATE TABLE IF NOT EXISTS entries (value INTEGER)');
            db.execute('INSERT INTO entries VALUES (42)');
            return {ok: true};
          },
          'GET /entries': ({db}) => db.query('SELECT value FROM entries'),
        };`,
      };
      const staticApp = await call('deploy_app', {slug: 'database', visibility: 'public', files}, writer);
      assert.equal(staticApp.json().result.structuredContent.storageEnabled, false);
      const enable = await call('redeploy_app', {slug: 'database', storage: true, files: [...files, api]}, writer);
      assert.equal(enable.json().result.structuredContent.storageEnabled, true, enable.body);
      assert.equal(enable.json().result.structuredContent.backendEnabled, true);
      const hostHeader = {host: 'database.' + host};
      const written = await server.inject({method: 'POST', url: '/api/add', headers: hostHeader});
      assert.equal(written.statusCode, 200, written.body);
      const replace = await call('redeploy_app', {slug: 'database', files: [...files, api]}, writer);
      assert.equal(replace.json().result.structuredContent.storageEnabled, true, replace.body);
      const stored = await server.inject({url: '/api/entries', headers: hostHeader});
      assert.deepEqual(stored.json(), [{value: 42}]);
      const disabled = await call('redeploy_app', {slug: 'database', storage: false, files: [...files, api]}, writer);
      assert.equal(disabled.json().result.structuredContent.storageEnabled, false, disabled.body);
    });
});

test('MCP routes stay disabled without a Keycloak issuer', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'quickhost-mcp-disabled-'));
  const server = await createServer({...config, data: dir});
  t.after(async () => { await server.close(); rmSync(dir, {recursive: true, force: true}); });
  assert.equal((await server.inject({method: 'POST', url: '/mcp', headers: {host}, payload: {}})).statusCode, 404);
  assert.equal((await server.inject({url: '/.well-known/oauth-protected-resource/mcp', headers: {host}})).statusCode, 404);
});
