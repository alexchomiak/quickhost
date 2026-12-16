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
const filesRead = 'quickhost.files.read';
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
      resource: origin + '/mcp', authorization_servers: [issuer], scopes_supported: [read, deploy, filesRead],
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
  assert.deepEqual(list.map((tool: {name: string}) => tool.name), ['list_apps', 'get_app_status', 'deploy_app', 'redeploy_app',
    'get_app_files', 'patch_app_files']);
  assert.deepEqual(list[2]._meta.securitySchemes, [{type: 'oauth2', scopes: [deploy]}]);
  assert.equal(list[3].annotations.destructiveHint, true);
  assert.deepEqual(list[4]._meta.securitySchemes, [{type: 'oauth2', scopes: [filesRead]}]);
  assert.equal(list[4].annotations.readOnlyHint, true);
  assert.equal(list[5].annotations.destructiveHint, true);
  for (const tool of [list[2], list[3], list[5]]) {
    assert.deepEqual(tool._meta['openai/fileParams'], ['attachments']);
    const attachment = tool.inputSchema.properties.attachments.items;
    assert.deepEqual(Object.keys(attachment.properties).sort(), ['download_url', 'file_id', 'file_name', 'mime_type']);
    assert.deepEqual([...attachment.required].sort(), ['download_url', 'file_id']);
    assert.equal((tool.inputSchema.properties.files ?? tool.inputSchema.properties.upsert).maxItems, 256);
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
  const editor = await token([filesRead, deploy], [filesRead, deploy]);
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

  await t.test('Reads and atomically patches the active revision', async () => {
    const slug = 'editor';
    const request = {slug, visibility: 'public', files: [...files,
      {path: 'assets/remove.png', content: 'AQID', encoding: 'base64'},
      {path: 'credentials.json', content: '{"secret":"protected"}'},
      {path: 'large.txt', content: 'x'.repeat(129 * 1024)},
      ...Array.from({length: 50}, (_, i) => ({path: `content/${i}.txt`, content: String(i)})),
    ]};
    const result = async (name: string, args: object, bearer = editor) =>
      (await call(name, {slug, ...args}, bearer)).json().result.structuredContent;
    const {revision} = await result('deploy_app', request);
    assert.ok(revision);
    assert.equal((await result('get_app_files', {}, writer)).error, 'role_required');
    assert.equal((await result('get_app_files', {}, await token([read], [filesRead]))).error, 'insufficient_scope');
    assert.equal((await result('patch_app_files', {expectedRevision: revision, remove: ['large.txt']},
      await token([filesRead], [filesRead]))).error, 'role_required');

    const page = await result('get_app_files', {});
    assert.equal(page.revision, revision);
    assert.equal(page.files.length, 50);
    assert.ok(page.nextAfter);
    const rest = await result('get_app_files', {revision, after: page.nextAfter});
    assert.equal(rest.nextAfter, null);
    assert.equal(new Set([...page.files, ...rest.files].map(file => file.path)).size, 53);
    const readFiles = await result('get_app_files', {revision, paths: ['index.html', 'assets/remove.png', 'large.txt']});
    assert.equal(readFiles.files[0].content, files[0].content);
    assert.equal(readFiles.files[1].bytes, 3);
    assert.equal(readFiles.files[1].content, undefined);
    assert.equal(readFiles.files[2].omitted, 'text_limit');
    assert.equal((await result('get_app_files', {paths: ['credentials.json']})).error, 'asset_not_found');
    assert.equal((await result('get_app_files', {paths: ['../quickhost.sqlite']})).error, 'invalid_input');

    const patch = (args: object) => result('patch_app_files', {expectedRevision: revision, ...args});
    const home = () => server.inject({url: '/', headers: {host: slug + '.' + host}});
    const replacementPage = {path: 'index.html', content: '<h1>Updated invitation</h1>'};
    for (const invalid of [
      {},
      {upsert: [{path: '../escape', content: 'bad'}]},
      {upsert: [{path: 'app.json', content: '{}'}]},
      {upsert: [{path: 'INDEX.html', content: 'conflict'}]},
      {upsert: [{path: 'assets', content: 'directory conflict'}]},
      {remove: ['index.html']},
    ]) assert.equal((await patch(invalid)).error, 'invalid_input');
    assert.equal((await patch({remove: ['content']})).error, 'asset_not_found');
    const broken = await patch({upsert: [replacementPage,
      {path: 'assets/fail.png', sourceUrl: 'https://cdn.example.test/expired?secret=hidden'}]});
    assert.equal(broken.error, 'asset_download_failed');
    assert.match(broken.message, /assets\/fail\.png/);
    assert.doesNotMatch(broken.message, /secret=hidden/);
    assert.equal((await result('get_app_files', {})).revision, revision);
    assert.equal((await home()).body, files[0].content);

    const [first, second] = await Promise.all([
      patch({upsert: [replacementPage], remove: ['assets/remove.png'],
        attachments: [{file_id: 'file_image', download_url: 'https://cdn.example.test/gift', file_name: 'gift.png'}]}),
      patch({upsert: [{path: 'content/1.txt', content: 'concurrent edit'}]}),
    ]);
    const winner = first.error ? second : first;
    const loser = first.error ? first : second;
    assert.equal(loser.error, 'revision_conflict');
    assert.equal(loser.currentRevision, winner.revision);
    const applied = first.error ? await result('patch_app_files', {expectedRevision: second.revision,
      upsert: [replacementPage], remove: ['assets/remove.png'],
      attachments: [{file_id: 'file_image', download_url: 'https://cdn.example.test/gift', file_name: 'gift.png'}]}) : first;
    assert.deepEqual(applied.changed, {upsert: ['assets/gift.png', 'index.html'], remove: ['assets/remove.png']});
    assert.equal(applied.visibility, 'public');
    assert.equal((await home()).body, replacementPage.content);
    const hostHeader = {host: slug + '.' + host};
    assert.deepEqual((await server.inject({url: '/assets/gift.png', headers: hostHeader})).rawPayload, binary);
    assert.equal((await server.inject({url: '/assets/remove.png', headers: hostHeader})).statusCode, 404);
    assert.equal((await server.inject({url: '/content/49.txt', headers: hostHeader})).body, '49');
    assert.equal((await result('get_app_files', {revision, paths: ['index.html']})).error, 'revision_conflict');
  });

  await t.test('SQLite remains available after an MCP redeploy and file patch',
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
      const {revision} = replace.json().result.structuredContent;
      const source = (await call('get_app_files', {slug: 'database', revision, paths: ['api.js']}, editor))
        .json().result.structuredContent;
      assert.equal(source.files[0].content, api.content);
      const patched = await call('patch_app_files', {slug: 'database', expectedRevision: revision,
        upsert: [{path: 'index.html', content: '<h1>Updated RSVP</h1>'}]}, editor);
      const updated = patched.json().result.structuredContent;
      assert.equal(updated.storageEnabled, true, patched.body);
      assert.equal(updated.backendEnabled, true);
      assert.notEqual(updated.revision, revision);
      assert.equal((await server.inject({url: '/', headers: hostHeader})).body, '<h1>Updated RSVP</h1>');
      assert.deepEqual((await server.inject({url: '/api/entries', headers: hostHeader})).json(), [{value: 42}]);
      const brokenBackend = await call('patch_app_files', {slug: 'database', expectedRevision: updated.revision,
        upsert: [{path: 'api.js', content: 'this is not a valid module'}]}, editor);
      assert.equal(brokenBackend.json().result.isError, true);
      assert.deepEqual((await server.inject({url: '/api/entries', headers: hostHeader})).json(), [{value: 42}]);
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
