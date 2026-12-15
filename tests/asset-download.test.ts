import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import type {IncomingMessage} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {test} from 'node:test';
import {createAssetDownloader} from '../apps/server/asset-download.ts';
import {buildDeploymentTree, deploymentFiles} from '../apps/server/mcp-files.ts';

const publicIP = {address: '93.184.215.14', family: 4 as const};
const response = (statusCode: number, headers = {}, chunks: Buffer[] = []) =>
  Object.assign(Readable.from(chunks), {statusCode, headers}) as unknown as IncomingMessage;
const signal = new AbortController().signal;

test('remote fetch checks each redirect and pins the destination before opening the connection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'quickhost-download-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const opened: string[] = [];
  const download = createAssetDownloader(['host.example.test'], async host => {
    if (host === 'private.example.test') return [{address: '10.20.30.40', family: 4}];
    if (host === 'mixed.example.test') return [publicIP, {address: '::ffff:127.0.0.1', family: 6}];
    return [publicIP];
  }, async (url, pinned) => {
    opened.push(url.hostname);
    assert.deepEqual(pinned, publicIP);
    return url.pathname === '/redirect'
      ? response(302, {location: 'https://private.example.test/blocked'})
      : response(200, {}, [Buffer.from([0, 127, 255])]);
  });
  const get = (sourceUrl: string, limit = 3) => download({path: 'assets/photo.png', sourceUrl}, join(root, 'image'), limit, signal);
  for (const source of [
    'https://localhost/example', 'http://127.0.0.1/example', 'https://mixed.example.test/file',
    'http://[::ffff:10.0.0.1]/example', 'https://site.host.example.test/example', 'ftp://public.example.test/file',
    'https://user:pass@public.example.test/file', 'https://public.example.test:8443/file',
  ]) {
    await assert.rejects(get(source), {code: 'asset_download_failed'});
  }
  assert.deepEqual(opened, []);
  await assert.rejects(get('https://public.example.test/redirect'), /assets\/photo\.png.*public IP/);
  assert.deepEqual(opened, ['public.example.test']);
  assert.equal(await get('https://public.example.test/file?sig=signed'), 3);
  assert.deepEqual(await readFile(join(root, 'image')), Buffer.from([0, 127, 255]));
});

test('asset streaming rejects oversized bodies and the bundle rejects oversized or conflicting output', async t => {
  const root = await mkdtemp(join(tmpdir(), 'quickhost-download-limit-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const download = createAssetDownloader([], async () => [publicIP],
    async () => response(200, {}, [Buffer.from([1, 2]), Buffer.from([3, 4])]));
  await assert.rejects(download({path: 'video.mp4', sourceUrl: 'https://cdn.example.test/video'},
    join(root, 'video'), 3, signal), /video\.mp4.*exceeds/);
  const real = {path: 'index.html', content: 'index'};
  assert.throws(() => deploymentFiles({files: [real, {path: 'a', content: 'file'}, {path: 'A/b', content: 'file'}]}), /file and a directory/);
  assert.throws(() => deploymentFiles({files: [real], attachments: [
    {download_url: 'https://cdn.example.test/file', file_id: 'file_test', file_name: '../bad.jpg'},
  ]}), /relative attachment path/);
  const large = 'a'.repeat(25 * 1024 ** 2);
  await assert.rejects(buildDeploymentTree(root, Array.from({length: 5}, (_, i) => ({path: String(i), content: large})),
    download, signal), /exceeds 100 MiB/);
});
