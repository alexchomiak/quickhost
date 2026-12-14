#!/usr/bin/env node
import {createInterface} from 'node:readline/promises';
import {Readable, Writable} from 'node:stream';
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync,
  rmSync, writeFileSync} from 'node:fs';
import {basename, dirname, join, resolve} from 'node:path';
import {homedir} from 'node:os';
import {request as httpRequest} from 'node:http';
import {parseArgs} from 'node:util';
import yazl from 'yazl';
import {checkSlug, config, invalid, manifest, MAX_EXTRACTED, MAX_FILES, MAX_UPLOAD, object, Problem,
  safePath, validateTree} from '../shared/bundle.ts';

const configFile = process.env.QUICKHOST_CLI_CONFIG ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'),
  'quickhost', 'credentials.json');
const usage = `Usage: quickhost [--json] <command>

  login [--url URL]                Test and save credentials
  validate DIRECTORY              Validate and package a deployment directory
  deploy DIRECTORY [--slug SLUG]   Deploy a new application
  update SLUG DIRECTORY           Redeploy an application
  list                            List applications
  info SLUG                       Get application metadata
  logs SLUG                       Get recent logs
  verify SLUG                     Check deployment status and public URL
  delete SLUG [--yes] [--purge-data]

Deploy and update also accept --name and --visibility.
Set QUICKHOST_URL and QUICKHOST_TOKEN for non-interactive use.
Set QUICKHOST_APP_PASSWORD to configure password-protected sharing.`;

function origin(value: string) {
  let url: URL;
  try { url = new URL(value); }
  catch { throw invalid('Set QUICKHOST_URL to the dashboard origin.'); }
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost'))
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw invalid('Use an HTTPS dashboard origin, or http://localhost for development.');
  }
  return url.origin;
}

function credentials() {
  const persisted = existsSync(configFile) && (!process.env.QUICKHOST_URL || !process.env.QUICKHOST_TOKEN)
    ? object(JSON.parse(readFileSync(configFile, 'utf8'))) : {};
  const url = origin(process.env.QUICKHOST_URL ?? String(persisted.url ?? ''));
  const key = process.env.QUICKHOST_TOKEN ?? (url === persisted.url ? persisted.token : undefined);
  if (typeof key !== 'string' || !key) throw new Problem(401, 'missing_token', 'Set QUICKHOST_TOKEN or run quickhost login.');
  return {url, key};
}

class Client {
  readonly url: string;
  private key: string;
  constructor(url: string, key: string) { this.url = url; this.key = key; }

  async request<T = Record<string, unknown>>(method: string, route: string, payload?: unknown) {
    const archive = Buffer.isBuffer(payload);
    const body = payload === undefined ? undefined : archive ? Uint8Array.from(payload) : JSON.stringify(payload);
    const headers: Record<string, string> = {Authorization: 'Bearer ' + this.key, Accept: 'application/json'};
    if (body) headers['Content-Type'] = archive ? 'application/zip' : 'application/json';
    const response = await fetch(this.url + '/api/v1' + route, {method, headers, body,
      redirect: 'manual', signal: AbortSignal.timeout(40000)});
    if (response.status >= 300 && response.status < 400) throw invalid('Use the canonical dashboard URL.');
    const result = await response.json().catch(() => undefined) as {error?: {code?: string; message?: string}} | undefined;
    if (!response.ok) throw new Problem(response.status, result?.error?.code ?? 'http_error',
      result?.error?.message?.replaceAll(this.key, '[redacted]') ?? `QuickHost returned HTTP ${response.status}.`);
    if (!result) throw new Problem(502, 'invalid_response', 'QuickHost returned an invalid response.');
    return result as T;
  }
}

const skip = (name: string) => name.startsWith('.') || ['node_modules', '__MACOSX', '__pycache__'].includes(name);

async function pack(directory: string, raw: Record<string, unknown> = {}) {
  const root = resolve(directory);
  if (!lstatSync(root, {throwIfNoEntry: false})?.isDirectory()) throw invalid('Select a directory containing index.html.');
  const settings = config(raw, manifest(root, basename(root)));
  validateTree(root, settings);
  const archive = new yazl.ZipFile();
  let count = 0;
  let size = 0;
  function add(path: string) {
    const folder = join(root, path);
    for (const entry of readdirSync(folder, {withFileTypes: true})) {
      if (skip(entry.name)) continue;
      const relative = safePath(path ? path + '/' + entry.name : entry.name);
      if (entry.isDirectory()) { add(relative); continue; }
      if (!entry.isFile()) throw invalid(`Remove symlinks or special files from the bundle: ${relative}`);
      if (/\.(?:db|sqlite3?|pem|key)(?:-wal|-journal|-shm)?$/i.test(entry.name)) {
        throw invalid(`Remove database or credential files before packing: ${relative}`);
      }
      count++;
      size += lstatSync(join(root, relative)).size;
      if (count > MAX_FILES || size > MAX_EXTRACTED) throw invalid('The folder exceeds 1,000 files or 64 MiB.');
      archive.addFile(join(root, relative), relative);
    }
  }
  add('');
  const stream = archive.outputStream as Readable;
  archive.on('error', error => stream.destroy(error));
  archive.end();
  const chunks: Buffer[] = [];
  let compressed = 0;
  for await (const chunk of stream) {
    compressed += chunk.length;
    if (compressed > MAX_UPLOAD) throw invalid('The ZIP exceeds 32 MiB.');
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return {archive: Buffer.concat(chunks), settings, count};
}

async function prompt(message: string, secret = false) {
  if (!process.stdin.isTTY) throw invalid('Set environment credentials and use --yes for non-interactive deletion.');
  const output = secret ? new Writable({write(_chunk, _encoding, done) { done(); }}) : process.stderr;
  if (secret) process.stderr.write(message);
  const terminal = createInterface({input: process.stdin, output, terminal: true});
  try { return (await terminal.question(secret ? '' : message)).trim(); }
  finally {
    terminal.close();
    if (secret) process.stderr.write('\n');
  }
}

interface Result {url?: string; apps?: {slug: string; status: string; url: string}[]; [key: string]: unknown}

async function run(args: string[]): Promise<Result> {
  const {positionals, values} = parseArgs({args, allowPositionals: true, options: {
    json: {type: 'boolean'}, url: {type: 'string'}, slug: {type: 'string'}, name: {type: 'string'},
    visibility: {type: 'string'}, yes: {type: 'boolean'}, 'purge-data': {type: 'boolean'},
  }});
  const [command, first, second, ...rest] = positionals;
  const count = ['deploy', 'validate', 'info', 'logs', 'verify', 'delete'].includes(command) ? 2
    : command === 'update' ? 3 : 1;
  if (rest.length || positionals.length !== count) throw invalid('Invalid arguments. Run quickhost --help.');
  if (command === 'login') {
    const url = origin(values.url ?? process.env.QUICKHOST_URL ?? await prompt('QuickHost URL: '));
    const key = process.env.QUICKHOST_TOKEN ?? await prompt('QuickHost API token: ', true);
    await new Client(url, key).request('GET', '/apps');
    mkdirSync(dirname(configFile), {recursive: true, mode: 0o700});
    const temporary = mkdtempSync(join(dirname(configFile), '.quickhost-'));
    try {
      const file = join(temporary, 'credentials.json');
      writeFileSync(file, JSON.stringify({url, token: key}), {mode: 0o600, flag: 'wx'});
      renameSync(file, configFile);
    } finally { rmSync(temporary, {recursive: true, force: true}); }
    return {success: true, url};
  }
  if (command === 'validate') {
    const {archive, settings, count} = await pack(first);
    return {success: true, config: settings, files: count, zipBytes: archive.byteLength};
  }
  if (!['deploy', 'update', 'list', 'info', 'logs', 'verify', 'delete'].includes(command)) {
    throw invalid('Unknown command. Run quickhost --help.');
  }
  const {url, key} = credentials();
  const client = new Client(url, key);
  if (command === 'list') return client.request('GET', '/apps');
  if (command === 'deploy' || command === 'update') {
    const raw: Record<string, unknown> = {};
    if (values.name) raw.name = values.name;
    if (values.visibility) raw.visibility = values.visibility;
    if (command === 'update') raw.slug = checkSlug(first);
    else if (values.slug) raw.slug = checkSlug(values.slug);
    const {archive, settings} = await pack(command === 'deploy' ? first : second, raw);
    const stage = await client.request<{bundle: string}>('POST', '/bundles?' + new URLSearchParams({name: settings.name}), archive);
    const overrides = command === 'deploy' ? settings : raw;
    const route = command === 'deploy' ? '/deploy' : `/apps/${settings.slug}/deploy`;
    const password = process.env.QUICKHOST_APP_PASSWORD;
    return client.request('POST', route, {bundle: stage.bundle, config: {...overrides, ...(password ? {password} : {})}});
  }
  const slug = checkSlug(first);
  const route = '/apps/' + slug;
  if (command === 'info') return client.request('GET', route);
  if (command === 'logs') return client.request('GET', route + '/logs');
  if (command === 'delete') {
    if (!values.yes) {
      const mode = values['purge-data'] ? ' and permanently erase its SQLite data' : ' and retain SQLite data';
      if ((await prompt(`Delete ${slug}${mode}? [y/N] `)).toLowerCase() !== 'y') throw invalid('Deletion cancelled.');
    }
    return client.request('DELETE', route + (values['purge-data'] ? '?purgeData=true' : ''));
  }
  const record = await client.request<{status: string; url: string; visibility: string}>('GET', route);
  if (record.status !== 'deployed') throw new Problem(409, 'not_deployed', `Application status is ${record.status}.`);
  const live = new URL(url);
  live.hostname = slug + '.' + live.hostname;
  if (live.origin !== record.url) throw new Problem(502, 'invalid_app_url', 'The application URL does not match the expected subdomain.');
  let status: number;
  let location: string | undefined;
  if (live.protocol === 'http:' && live.hostname === slug + '.localhost') {
    ({status, location} = await new Promise<{status: number; location?: string}>((resolve, reject) => {
      const request = httpRequest({hostname: 'localhost', port: live.port || 80, path: '/',
        headers: {Host: live.host}, signal: AbortSignal.timeout(15000)}, reply => {
        reply.resume();
        resolve({status: reply.statusCode ?? 500, location: reply.headers.location});
      });
      request.once('error', reject);
      request.end();
    }));
  } else {
    const check = await fetch(live, {redirect: 'manual', signal: AbortSignal.timeout(15000)});
    await check.body?.cancel();
    status = check.status;
    location = check.headers.get('location') ?? undefined;
  }
  if (record.visibility === 'private' && status === 303 && location === url + '/access/' + slug) {
    return {success: true, url: record.url, status: 'private_access_required'};
  }
  if (status < 200 || status >= 300) throw new Problem(status, 'verification_failed', `Application returned HTTP ${status}.`);
  return {success: true, url: record.url, status: record.visibility === 'password-protected' ? 'password_prompt_reachable' : 'reachable',
    httpStatus: status};
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h') || !args.length) console.log(usage);
else {
  try {
    const result = await run(args);
    if (args.includes('--json')) console.log(JSON.stringify(result));
    else if (result.apps) for (const app of result.apps) console.log(`${app.slug}\t${app.status}\t${app.url}`);
    else if (result.url && ['deploy', 'update', 'verify'].some(command => args.includes(command))) console.log(result.url);
    else console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    const problem = error instanceof Problem ? error : new Problem(503, 'cli_error',
      error instanceof Error ? error.message : 'The operation failed.');
    const response = {success: false, error: {code: problem.code, message: problem.message}};
    if (args.includes('--json')) console.log(JSON.stringify(response));
    else console.error('quickhost: ' + problem.message);
    process.exitCode = [401, 403].includes(problem.status) ? 3 : problem.status >= 500 ? 4 : 1;
  }
}
