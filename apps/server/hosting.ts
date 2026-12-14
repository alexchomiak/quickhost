import {createReadStream, closeSync, fstatSync, openSync, constants} from 'node:fs';
import {extname} from 'node:path';
import type {FastifyReply, FastifyRequest} from 'fastify';
import {Problem} from '../../packages/shared/bundle.ts';

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg',
  '.wav': 'audio/wav', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.otf': 'font/otf', '.wasm': 'application/wasm', '.pdf': 'application/pdf',
  '.zip': 'application/zip', '.vtt': 'text/vtt', '.csv': 'text/csv; charset=utf-8',
};
export const mime = (file: string) => types[extname(file).toLowerCase()] ?? 'application/octet-stream';

export function serveFile(request: FastifyRequest, reply: FastifyReply, path: string, ranges = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let streaming = false;
  try {
    const size = fstatSync(fd).size;
    let start = 0;
    let end = size - 1;
    const range = ranges && request.headers.range;
    if (ranges) reply.header('Accept-Ranges', 'bytes');
    if (range) {
      const match = /^bytes=(\d{0,12})-(\d{0,12})$/.exec(range);
      if (match?.[1]) {
        start = Number(match[1]);
        if (match[2]) end = Math.min(end, Number(match[2]));
      } else if (match?.[2]) start = Math.max(0, size - Number(match[2]));
      else start = size;
      if (start >= size || end < start) return reply.code(416).header('Content-Range', `bytes */${size}`).send();
      reply.code(206).header('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    reply.type(mime(path)).header('Content-Length', Math.max(0, end - start + 1));
    // Fastify normally supplies the length from a body. For HEAD, suppress the stream
    // at the socket while retaining the asset's real representation length.
    if (request.method === 'HEAD') {
      reply.hijack();
      const headers = Object.entries(reply.getHeaders()).flatMap(([name, value]) =>
        value === undefined ? [] : (Array.isArray(value) ? value : [value]).flatMap(item => [name, String(item)]));
      reply.raw.writeHead(reply.statusCode, headers);
      reply.raw.end();
      return reply;
    }
    if (!size) return reply.send(Buffer.alloc(0));
    const stream = createReadStream(path, {fd, start, end, autoClose: true});
    streaming = true;
    return reply.send(stream);
  } finally {
    if (!streaming) closeSync(fd);
  }
}

export class RateLimits {
  private records = new Map<string, {credit: number; stamp: number}>();

  demand(key: string, max: number, seconds: number) {
    const stamp = performance.now();
    const previous = this.records.get(key);
    const credit = previous ? Math.min(max, previous.credit + (stamp - previous.stamp) * max / (seconds * 1000)) : max;
    this.records.delete(key);
    this.records.set(key, {credit: Math.max(0, credit - 1), stamp});
    if (this.records.size > 4096) this.records.delete(this.records.keys().next().value!);
    if (credit < 1) throw new Problem(429, 'rate_limited', 'Too many requests. Try again shortly.');
  }
}

export function passwordPage(name: string, wrong = false) {
  const escaped = name.replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]!));
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Open ${escaped}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#10131a;color:#edf0fa;font:16px system-ui}
main{width:min(86vw,380px);padding:28px;border:1px solid #34394b;border-radius:15px;background:#191e29;box-sizing:border-box}
small{color:#b9a6ff}input,button{display:block;font:inherit;width:100%;box-sizing:border-box;padding:11px;margin-top:10px;border-radius:7px}
input{background:#111520;border:1px solid #454b61;color:white}button{background:#b9a6ff;color:#161023;border:0;font-weight:700}p{color:#fcb1ba}</style>
<main><small>QuickHost</small><h1>${escaped}</h1>${wrong ? '<p role="alert">Incorrect password.</p>' : ''}
<form method="post" action="/.quickhost/unlock"><label for="password">Application password</label>
<input id="password" name="password" type="password" required maxlength="256" autocomplete="current-password" autofocus>
<button>Open application</button></form></main></html>`;
}
