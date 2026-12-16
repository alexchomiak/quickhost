import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import yazl from 'yazl';
import {createServer} from '../apps/server/index.ts';

const management = 'host.example.test';
const origin = 'https://' + management;
const worker = resolve(process.env.QUICKHOST_WORKER ?? 'build/quickhost-worker');
type Server = Awaited<ReturnType<typeof createServer>>;

async function zip(files: Record<string, string | Buffer>) {
  const archive = new yazl.ZipFile();
  for (const [name, value] of Object.entries(files)) archive.addBuffer(Buffer.from(value), name);
  archive.end();
  const chunks = [];
  for await (const chunk of archive.outputStream) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks);
}

const cookie = (value: string | string[] | undefined) => String(value).split(';')[0];

async function authenticate(server: Server) {
  const login = await server.inject({method: 'POST', url: '/api/v1/session', headers: {host: management, origin},
    payload: {password: 'a test administrator password'}});
  assert.equal(login.statusCode, 200, login.body);
  assert.match(String(login.headers['set-cookie']), /^__Host-qh-admin=[\w-]+; Path=\/; Max-Age=36000; HttpOnly; SameSite=Lax; Secure$/);
  const session = cookie(login.headers['set-cookie']);
  const result = await server.inject({method: 'POST', url: '/api/v1/tokens',
    headers: {host: management, origin, cookie: session}, payload: {name: 'test'}});
  assert.equal(result.statusCode, 201, result.body);
  const {token, id} = result.json();
  return {session, id: String(id), authorization: 'Bearer ' + token};
}

async function stage(server: Server, authorization: string, files: Record<string, string | Buffer>) {
  const response = await server.inject({method: 'POST', url: '/api/v1/bundles',
    headers: {host: management, authorization, 'content-type': 'application/zip'}, payload: await zip(files)});
  assert.equal(response.statusCode, 201, response.body);
  return String(response.json().bundle);
}

async function deploy(server: Server, authorization: string, slug: string, files: Record<string, string | Buffer>,
  settings: Record<string, unknown> = {}, update = false) {
  const bundle = await stage(server, authorization, files);
  return server.inject({method: 'POST', url: update ? `/api/v1/apps/${slug}/deploy` : '/api/v1/deploy',
    headers: {host: management, authorization}, payload: {bundle, config: {slug, ...settings}}});
}

const options = (data: string) => ({domain: management, scheme: 'https' as const,
  data, password: 'a test administrator password', worker});

test('management access, atomic static deploy, nested assets, source archive, and token revocation', async t => {
  const data = mkdtempSync(join(tmpdir(), 'quickhost-static-'));
  const server = await createServer(options(data));
  t.after(async () => { await server.close(); rmSync(data, {recursive: true, force: true}); });
  const request = server.inject.bind(server);
  assert.equal((await request({url: '/api/v1/apps', headers: {host: management}})).statusCode, 401);
  assert.equal((await request({url: '/healthz', headers: {host: 'other.example.test'}})).statusCode, 404);
  const {id, session, authorization} = await authenticate(server);
  const unauthorized = await request({method: 'POST', url: '/api/v1/apps',
    headers: {host: management, origin: 'https://website.' + management, cookie: session}, payload: {slug: 'blocked'}});
  assert.equal(unauthorized.statusCode, 403);
  const files = {'project/index.html': '<h1>Hello</h1>', 'project/assets/nested/preview.png': Buffer.from([0, 2, 4, 6, 8]),
    'project/app.json': '{"name":"Test site","backend":false}', 'project/api.js': 'private source'};
  const result = await deploy(server, authorization, 'website', files);
  assert.equal(result.statusCode, 201, result.body);
  assert.equal(result.json().url, 'https://website.' + management);
  const appHost = {host: 'website.' + management};
  const html = await request({url: '/', headers: appHost});
  assert.equal(html.body, '<h1>Hello</h1>');
  assert.match(String(html.headers['content-type']), /text\/html/);
  const asset = await request({url: '/assets/nested/preview.png', headers: {...appHost, range: 'bytes=1-3'}});
  assert.equal(asset.statusCode, 206);
  assert.deepEqual(asset.rawPayload, Buffer.from([2, 4, 6]));
  for (const url of ['/api.js', '/app.json', '/%2e%2e/metadata/quickhost.sqlite']) {
    assert.equal((await request({url, headers: appHost})).statusCode, 404, url);
  }
  const source = await request({url: '/api/v1/apps/website/source', headers: {host: management, authorization}});
  assert.equal(source.statusCode, 200, source.body);
  assert.equal(source.rawPayload.subarray(0, 2).toString(), 'PK');
  const failed = await deploy(server, authorization, 'website', {'index.html': 'Replacement'},
    {entrypoint: 'missing.html'}, true);
  assert.equal(failed.statusCode, 400, failed.body);
  assert.equal((await request({url: '/', headers: appHost})).body, '<h1>Hello</h1>');
  const revoke = await request({method: 'DELETE', url: '/api/v1/tokens/' + id, headers: {host: management, origin, cookie: session}});
  assert.equal(revoke.statusCode, 200, revoke.body);
  assert.equal((await request({url: '/api/v1/apps', headers: {host: management, authorization}})).statusCode, 401);
});

test('password and private modes gate assets and APIs, and grant tokens are single use', async t => {
  const data = mkdtempSync(join(tmpdir(), 'quickhost-sharing-'));
  const server = await createServer(options(data));
  t.after(async () => { await server.close(); rmSync(data, {recursive: true, force: true}); });
  const {session, authorization} = await authenticate(server);
  const record = await deploy(server, authorization, 'event', {'index.html': 'Shared content'},
    {visibility: 'password-protected', password: 'a shared password'});
  assert.equal(record.statusCode, 201, record.body);
  const appHost = {host: 'event.' + management};
  assert.match((await server.inject({url: '/', headers: appHost})).body, /Application password/);
  assert.equal((await server.inject({url: '/api/anything', headers: appHost})).statusCode, 401);
  const unlock = await server.inject({method: 'POST', url: '/.quickhost/unlock', headers: {...appHost,
    origin: 'https://' + appHost.host, 'content-type': 'application/x-www-form-urlencoded'}, payload: 'password=a+shared+password'});
  assert.equal(unlock.statusCode, 303, unlock.body);
  const pass = cookie(unlock.headers['set-cookie']);
  assert.equal((await server.inject({url: '/', headers: {...appHost, cookie: pass}})).body, 'Shared content');
  const settings = await server.inject({method: 'PATCH', url: '/api/v1/apps/event', headers: {host: management, authorization},
    payload: {visibility: 'private'}});
  assert.equal(settings.statusCode, 200, settings.body);
  const authRedirect = await server.inject({url: '/', headers: {...appHost, cookie: pass + '; ' + session}});
  assert.equal(authRedirect.headers.location, origin + '/access/event');
  const preview = await server.inject({url: '/access/event', headers: {host: management, cookie: session}});
  assert.equal(preview.statusCode, 303, preview.body);
  const grant = new URL(String(preview.headers.location));
  const consume = () => server.inject({url: grant.pathname + grant.search, headers: appHost});
  const granted = await consume();
  assert.equal(granted.statusCode, 303, granted.body);
  assert.equal((await consume()).statusCode, 403);
  assert.equal((await server.inject({url: '/', headers: {...appHost, cookie: cookie(granted.headers['set-cookie'])}})).body,
    'Shared content');
});

test('database explorer browses, queries and edits app data through the administrator dashboard', async t => {
  const data = mkdtempSync(join(tmpdir(), 'quickhost-db-explorer-'));
  const server = await createServer(options(data));
  t.after(async () => { await server.close(); rmSync(data, {recursive: true, force: true}); });
  const {session, authorization} = await authenticate(server);
  for (const [slug, storage] of [['entries', true], ['uninitialized', true], ['static-app', false]] as const) {
    const result = await server.inject({method: 'POST', url: '/api/v1/apps', headers: {host: management, authorization},
      payload: {slug, backend: storage, storage}});
    assert.equal(result.statusCode, 201, result.body);
  }
  const db = new DatabaseSync(join(data, 'databases', 'entries.sqlite'));
  try {
    db.exec(`
      CREATE TABLE guests (name TEXT NOT NULL UNIQUE, note TEXT DEFAULT 'pending', photo BLOB);
      CREATE TABLE "odd""table" ("key" TEXT, group_id INT, note TEXT, PRIMARY KEY ("key", group_id)) WITHOUT ROWID;
      INSERT INTO "odd""table" VALUES ('a', 1, 'original'), ('a', 2, 'neighbor');
      WITH RECURSIVE n(x) AS (VALUES (1) UNION ALL SELECT x + 1 FROM n WHERE x < 55)
        INSERT INTO guests(name) SELECT 'Guest ' || x FROM n;
      UPDATE guests SET photo = x'00FF' WHERE rowid = 1;
    `);
  } finally {
    db.close();
  }
  const request = (payload: object, slug = 'entries', headers: Record<string, string> = {host: management, origin, cookie: session}) =>
    server.inject({method: 'POST', url: `/api/v1/apps/${slug}/database`, headers, payload});
  const ok = async (payload: object, slug?: string) => {
    const response = await request(payload, slug);
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  assert.equal((await request({op: 'tables'}, 'entries', {host: management, origin, authorization})).statusCode, 401);
  assert.equal((await request({op: 'tables'}, 'entries', {host: management, cookie: session})).statusCode, 403);
  assert.equal((await request({op: 'tables'}, 'static-app')).json().error.code, 'storage_disabled');
  assert.deepEqual(await ok({op: 'tables'}, 'uninitialized'), {tables: [], nextAfter: null});
  assert.equal(existsSync(join(data, 'databases', 'uninitialized.sqlite')), false);
  assert.deepEqual((await ok({op: 'tables'})).tables, ['guests', 'odd"table']);
  const page = await ok({op: 'rows', table: 'guests'});
  assert.deepEqual(page.columns.map((column: {name: string}) => column.name), ['name', 'note', 'photo']);
  assert.equal(page.rows.length, 50);
  assert.equal(page.nextOffset, 50);
  const next = await ok({op: 'rows', table: 'guests', offset: page.nextOffset});
  assert.equal(next.rows.length, 5);
  assert.equal(next.nextOffset, null);
  assert.deepEqual(page.rows[0].cells[2], {type: 'blob', bytes: 2, value: 'AP8='});

  const query = await ok({op: 'query', sql: 'SELECT COUNT(*) AS total, 9223372036854775807 AS total FROM guests;'});
  assert.deepEqual(query.columns, ['total', 'total']);
  assert.deepEqual(query.rows, [[{type: 'integer', value: '55'}, {type: 'integer', value: '9223372036854775807'}]]);
  assert.equal((await request({op: 'query', sql: 'UPDATE guests SET note = NULL'})).statusCode, 400);
  assert.equal((await request({op: 'query', sql: 'SELECT 1; SELECT 2;'})).statusCode, 400);

  const {ref} = page.rows[0];
  await ok({op: 'update', table: 'guests', ref, values: {note: {type: 'null'}}});
  const stale = await request({op: 'delete', table: 'guests', ref});
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().error.code, 'row_changed');
  const changed = await ok({op: 'rows', table: 'guests'});
  assert.deepEqual(changed.rows[0].cells, [page.rows[0].cells[0], null, page.rows[0].cells[2]]);
  await ok({op: 'delete', table: 'guests', ref: changed.rows[0].ref});
  await ok({op: 'insert', table: 'guests', values: {name: {type: 'text', value: 'New Guest'}}});
  const added = await ok({op: 'query', sql: "SELECT note FROM guests WHERE name = 'New Guest'"});
  assert.deepEqual(added.rows, [[{type: 'text', value: 'pending'}]]);
  assert.equal((await request({op: 'insert', table: 'guests', values: {name: {type: 'text', value: 'New Guest'}}})).statusCode, 400);

  const table = 'odd"table';
  const composite = await ok({op: 'rows', table});
  await ok({op: 'update', table, ref: composite.rows[0].ref, values: {note: {type: 'text', value: 'edited'}}});
  const updated = await ok({op: 'rows', table});
  assert.deepEqual(updated.rows.map((row: {cells: {value: string}[]}) => row.cells[2].value), ['edited', 'neighbor']);
});

const handlers = `
let invocations = 0;
export default {
  'POST /increment': async ({db, body}) => {
    db.execute('CREATE TABLE IF NOT EXISTS entries (value INTEGER)');
    db.transaction([{sql: 'INSERT INTO entries VALUES (?)', params: [body.value]}]);
    return {invocations: ++invocations, values: db.query('SELECT value FROM entries ORDER BY rowid')};
  },
  'GET /entries': ({db}) => db.query('SELECT value FROM entries ORDER BY rowid'),
  'GET /capabilities': () => ({process: typeof process, require: typeof require, fetch: typeof fetch, std: typeof std}),
  'GET /attach': ({db}) => db.execute("ATTACH DATABASE ':memory:' AS elsewhere"),
  'GET /slow-query': ({db}) => db.query('WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers) SELECT SUM(n) FROM numbers'),
  'GET /hang': () => { while (true) {} },
  'GET /recover': () => ({ok: true})
};`;

test('sandbox, cache isolation, bounded execution, database persistence, and separate SQLite data',
  {skip: !existsSync(worker) ? 'Build the QuickJS worker first.' : false}, async t => {
    const data = mkdtempSync(join(tmpdir(), 'quickhost-runtime-'));
    let server = await createServer(options(data));
    t.after(async () => { await server.close(); rmSync(data, {recursive: true, force: true}); });
    const {authorization} = await authenticate(server);
    const files = {'index.html': '<p>Backend app</p>', 'api.js': handlers,
      'app.json': '{"backend":true,"storage":true}'};
    for (const slug of ['first', 'second']) {
      const response = await deploy(server, authorization, slug, files);
      assert.equal(response.statusCode, 201, response.body);
    }
    const run = (slug: string, path: string, payload?: object) => server.inject({
      method: payload ? 'POST' : 'GET', url: '/api/' + path, headers: {host: slug + '.' + management},
      ...(payload ? {payload} : {}),
    });
    assert.deepEqual((await run('first', 'capabilities')).json(),
      {process: 'undefined', require: 'undefined', fetch: 'undefined', std: 'undefined'});
    const started = await run('first', 'increment', {value: 1});
    assert.equal(started.statusCode, 200, started.body);
    assert.deepEqual(started.json(), {invocations: 1, values: [{value: 1}]});
    assert.deepEqual((await run('first', 'increment', {value: 2})).json(), {invocations: 1, values: [{value: 1}, {value: 2}]});
    assert.deepEqual((await run('second', 'increment', {value: 7})).json(), {invocations: 1, values: [{value: 7}]});
    assert.equal((await run('first', 'attach')).statusCode, 500);
    assert.equal((await run('first', 'slow-query')).statusCode, 504);
    assert.equal((await run('first', 'hang')).statusCode, 504);
    assert.deepEqual((await run('second', 'recover')).json(), {ok: true});
    const broken = await deploy(server, authorization, 'first', {...files, 'api.js': 'export default {'}, {}, true);
    assert.equal(broken.statusCode, 422, broken.body);
    assert.deepEqual((await run('first', 'recover')).json(), {ok: true});
    const updated = await deploy(server, authorization, 'first',
      {...files, 'api.js': handlers.replace('({ok: true})', '({ok: true, revision: 2})')}, {}, true);
    assert.equal(updated.statusCode, 200, updated.body);
    assert.deepEqual((await run('first', 'recover')).json(), {ok: true, revision: 2});
    await server.close();
    server = await createServer(options(data));
    assert.deepEqual((await run('first', 'increment', {value: 3})).json(),
      {invocations: 1, values: [{value: 1}, {value: 2}, {value: 3}]});
    const {session} = await authenticate(server);
    const database = (payload: object) => server.inject({method: 'POST', url: '/api/v1/apps/first/database',
      headers: {host: management, origin, cookie: session}, payload});
    const inspected = await database({op: 'rows', table: 'entries'});
    assert.equal(inspected.statusCode, 200, inspected.body);
    const edit = await database({op: 'update', table: 'entries', ref: inspected.json().rows[0].ref,
      values: {value: {type: 'integer', value: '42'}}});
    assert.equal(edit.statusCode, 200, edit.body);
    assert.deepEqual((await run('first', 'entries')).json(), [{value: 42}, {value: 2}, {value: 3}]);
    assert.deepEqual((await run('second', 'entries')).json(), [{value: 7}]);
    const remove = await server.inject({method: 'DELETE', url: '/api/v1/apps/first', headers: {host: management, authorization}});
    assert.equal(remove.json().dataPreserved, true);
    assert.ok(existsSync(join(data, 'databases', 'first.sqlite')));
    const erase = await server.inject({method: 'DELETE', url: '/api/v1/apps/first?purgeData=true', headers: {host: management, authorization}});
    assert.equal(erase.json().dataPreserved, false);
    assert.ok(!existsSync(join(data, 'databases', 'first.sqlite')));
    assert.ok(readFileSync(join(data, 'databases', 'second.sqlite')).length > 0);
  });
