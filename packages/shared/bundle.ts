import {existsSync, lstatSync, readFileSync} from 'node:fs';
import {join} from 'node:path';

export const MAX_UPLOAD = 32 * 1024 * 1024;
export const MAX_EXTRACTED = 64 * 1024 * 1024;
export const MAX_FILES = 1000;
export const MAX_BACKEND = 128 * 1024;
export const MAX_DATABASE = 16 * 1024 * 1024;
export const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const reserved = new Set(['www', 'api', 'admin', 'dashboard', 'localhost', 'mail', 'assets', 'static', 'quickhost']);
const visibilities = ['public', 'password-protected', 'private'] as const;
export type Visibility = typeof visibilities[number];

export interface Config {
  name: string;
  slug: string;
  description: string;
  version: string;
  icon: string;
  visibility: Visibility;
  entrypoint: string;
  backend: boolean;
  storage: boolean;
  enabled: boolean;
}

export class Problem extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const invalid = (message: string) => new Problem(400, 'invalid_input', message);
export const missing = (message: string, code = 'not_found') => new Problem(404, code, message);

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('Send a JSON object.');
  return value as Record<string, unknown>;
}

export function checkSlug(value: unknown): string {
  if (typeof value !== 'string' || !SLUG.test(value) || reserved.has(value)) {
    throw invalid('Use a non-reserved slug of up to 63 lowercase letters, digits and hyphens.');
  }
  return value;
}

export function slugify(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 63).replace(/-$/, '');
  return !slug || reserved.has(slug) ? ('app-' + slug).replace(/-$/, '') : slug;
}

export function safePath(value: unknown, publicFile = false): string {
  if (typeof value !== 'string' || value.length > 512 || /[\\:\x00-\x1f\x7f]/.test(value)) {
    throw invalid('Use relative application paths with forward slashes.');
  }
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || Buffer.byteLength(part) > 240)) {
    throw invalid('Use safe relative application paths.');
  }
  const leaf = parts.at(-1)!.toLowerCase();
  if (publicFile && (parts.some(part => part.startsWith('.')) || parts[0].toLowerCase() === 'api'
      || ['api.js', 'app.json'].includes(leaf) || /\.(?:db|sqlite3?|key|pem)(?:-journal|-wal|-shm)?$/.test(leaf))) {
    throw missing('Application file not found.', 'asset_not_found');
  }
  return value;
}

export function defaults(hint: string): Config {
  const name = hint.trim().slice(0, 100) || 'New application';
  return {name, slug: slugify(name), description: '', version: '', icon: '', visibility: 'public',
    entrypoint: 'index.html', backend: false, storage: false, enabled: true};
}

export function config(raw: Record<string, unknown>, base: Config): Config {
  const result = {...base};
  const strings = {name: 100, description: 500, version: 50, icon: 512, entrypoint: 512} as const;
  for (const [name, limit] of Object.entries(strings) as [keyof typeof strings, number][]) {
    if (!Object.hasOwn(raw, name)) continue;
    const value = raw[name];
    if (typeof value !== 'string' || value.length > limit || (['name', 'entrypoint'].includes(name) && !value.trim())) {
      throw invalid(`Invalid ${name}.`);
    }
    result[name] = value.trim();
  }
  for (const field of ['backend', 'storage', 'enabled'] as const) {
    if (!Object.hasOwn(raw, field)) continue;
    if (typeof raw[field] !== 'boolean') throw invalid(`${field} must be true or false.`);
    result[field] = raw[field];
  }
  if (Object.hasOwn(raw, 'slug')) result.slug = checkSlug(raw.slug);
  if (Object.hasOwn(raw, 'visibility')) {
    if (!visibilities.includes(raw.visibility as Visibility)) throw invalid('Choose a supported visibility mode.');
    result.visibility = raw.visibility as Visibility;
  }
  for (const path of [result.entrypoint, result.icon].filter(Boolean)) {
    try { safePath(path, true); } catch { throw invalid('Entrypoint and icon must be public file paths.'); }
  }
  return result;
}

export function isFile(path: string): boolean {
  return lstatSync(path, {throwIfNoEntry: false})?.isFile() ?? false;
}

export function manifest(root: string, hint: string, defaultStorage = false): Config {
  const base = defaults(hint);
  base.storage = defaultStorage;
  base.backend = isFile(join(root, 'api.js'));
  const path = join(root, 'app.json');
  if (!existsSync(path)) return base;
  if (!isFile(path) || lstatSync(path).size > 16384) throw invalid('app.json must be a regular JSON file of up to 16 KiB.');
  let raw: Record<string, unknown>;
  try { raw = object(JSON.parse(readFileSync(path, 'utf8'))); }
  catch { throw invalid('app.json must contain a valid JSON object.'); }
  if (typeof raw.name === 'string' && raw.name.trim()) base.slug = slugify(raw.name);
  return config(raw, base);
}

export function validateTree(root: string, settings: Config): void {
  if (!isFile(join(root, 'index.html'))) throw invalid('The bundle needs a root index.html.');
  if (!isFile(join(root, settings.entrypoint))) throw invalid('The configured entrypoint does not exist.');
  if (settings.icon && !isFile(join(root, settings.icon))) throw invalid('The configured icon does not exist.');
  if (settings.storage && !settings.backend) throw invalid('Enable the backend before enabling SQLite storage.');
  if (settings.backend) backendSource(root);
}

export function backendSource(root: string): string {
  const path = join(root, 'api.js');
  if (!isFile(path) || lstatSync(path).size > MAX_BACKEND) throw invalid('A backend needs root api.js of at most 128 KiB.');
  try { return new TextDecoder('utf-8', {fatal: true}).decode(readFileSync(path)); }
  catch { throw invalid('api.js must be valid UTF-8.'); }
}
