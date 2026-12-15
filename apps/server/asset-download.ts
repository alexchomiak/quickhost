import {Resolver} from 'node:dns/promises';
import {createWriteStream} from 'node:fs';
import {request as httpRequest} from 'node:http';
import type {IncomingMessage, RequestOptions} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {BlockList, isIP} from 'node:net';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {Problem} from '../../packages/shared/bundle.ts';

type Address = {address: string; family: 4 | 6};
type ResolveHost = (host: string, signal: AbortSignal) => Promise<Address[]>;
type OpenResponse = (url: URL, address: Address, signal: AbortSignal) => Promise<IncomingMessage>;
const MAX_REDIRECTS = 4;
const FILE_TIMEOUT = 25_000;
const IDLE_TIMEOUT = 7_000;
const forbidden = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) forbidden.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) forbidden.addSubnet(address, prefix, 'ipv6');
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');

function isPublic({address, family}: Address) {
  if (isIP(address) !== family) return false;
  if (family === 4) return !forbidden.check(address, 'ipv4');
  return globalIPv6.check(address, 'ipv6') && !forbidden.check(address, 'ipv6');
}

async function resolveHost(host: string, signal: AbortSignal): Promise<Address[]> {
  const resolver = new Resolver({timeout: 3500, tries: 1});
  const cancel = () => resolver.cancel();
  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, {once: true});
  try {
    const results = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    signal.throwIfAborted();
    return results.flatMap((result, index) => {
      if (result.status === 'fulfilled') return result.value.map(address => ({address, family: index === 0 ? 4 : 6}));
      if (['ENODATA', 'ENOTFOUND'].includes(result.reason?.code)) return [];
      throw new Error('The source hostname could not be resolved safely.');
    });
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

function openResponse(url: URL, pinned: Address, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    // Keep the original host for HTTP and TLS identity, and connect to the checked address only.
    const options: RequestOptions = {
      agent: false, signal, family: pinned.family, maxHeaderSize: 16 * 1024,
      headers: {'Accept-Encoding': 'identity'},
      lookup: (_host, _options, done) => done(null, pinned.address, pinned.family),
    };
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, options, resolve);
    request.once('error', reject);
    request.setTimeout(IDLE_TIMEOUT, () => request.destroy(new Error('The remote server stopped responding.')));
    request.end();
  });
}

function readUrl(value: string, base?: URL) {
  let url: URL;
  try { url = new URL(value, base); }
  catch { throw new Error('Use a downloadable HTTP or HTTPS URL.'); }
  if (value.length > 8192 || !['https:', 'http:'].includes(url.protocol) || url.username || url.password
      || url.port || url.hash || (base?.protocol === 'https:' && url.protocol !== 'https:')) {
    throw new Error('The URL or redirect uses an unsupported protocol, port, credential, or fragment.');
  }
  return url;
}

export function createAssetDownloader(deniedHosts: string[], resolve: ResolveHost = resolveHost,
  open: OpenResponse = openResponse) {
  return async (asset: {path: string; sourceUrl: string}, target: string, limit: number, deploymentSignal: AbortSignal) => {
    const signal = AbortSignal.any([deploymentSignal, AbortSignal.timeout(FILE_TIMEOUT)]);
    let input: IncomingMessage | undefined;
    try {
      let url = readUrl(asset.sourceUrl);
      for (let hop = 0; ; hop++) {
        signal.throwIfAborted();
        const host = url.hostname.replace(/^\[|\]$|\.$/g, '').toLowerCase();
        if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
            || deniedHosts.some(name => host === name || host.endsWith('.' + name))) {
          throw new Error('The source hostname is blocked.');
        }
        const family = isIP(host);
        const addresses: Address[] = family === 4 || family === 6 ? [{address: host, family}] : await resolve(host, signal);
        if (addresses.length === 0 || addresses.some(address => !isPublic(address))) {
          throw new Error('The source must resolve only to public IP addresses.');
        }
        input = await open(url, addresses[0], signal);
        const status = input.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          const location = input.headers.location;
          input.destroy();
          if (!location || hop >= MAX_REDIRECTS) throw new Error('The source returned an invalid redirect or too many redirects.');
          url = readUrl(location, url);
          continue;
        }
        if (status !== 200) throw new Error(`The remote server returned HTTP ${status}.`);
        const encoding = input.headers['content-encoding'];
        if (encoding && encoding.toLowerCase() !== 'identity') throw new Error('The remote server did not return raw file bytes.');
        const length = input.headers['content-length'];
        if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > limit)) {
          throw new Error('The file exceeds the 25 MiB per-file or 100 MiB deployment limit.');
        }
        let size = 0;
        const bound = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            size += chunk.length;
            done(size > limit ? new Error('The file exceeds the 25 MiB per-file or 100 MiB deployment limit.') : null, chunk);
          },
        });
        await pipeline(input, bound, createWriteStream(target, {flags: 'wx', mode: 0o600}), {signal});
        return size;
      }
    } catch (error) {
      // Network/TLS errors can carry a source URL or filesystem path. Expose only our own reasons.
      const message = signal.aborted ? 'The download timed out or the deployment was cancelled.'
        : error instanceof Error && !('code' in error) ? error.message : 'The remote connection or file transfer failed.';
      throw new Problem(422, 'asset_download_failed', `Could not download "${asset.path}". ${message}`);
    } finally {
      input?.destroy();
    }
  };
}
