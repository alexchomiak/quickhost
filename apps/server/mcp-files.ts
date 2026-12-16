import {constants} from 'node:fs';
import {copyFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {z} from 'zod';
import {MAX_FILES, Problem, invalid, missing, safePath} from '../../packages/shared/bundle.ts';
import {listFiles} from './archive.ts';
import {mime} from './hosting.ts';
import type {createAssetDownloader} from './asset-download.ts';

const MiB = 1024 ** 2;
const MAX_FILE_BYTES = 25 * MiB;
const MAX_DEPLOYMENT_BYTES = 100 * MiB;
const MAX_DEPLOYMENT_FILES = 256;
const LIST_PAGE = 50;
const MAX_TEXT_FILE = 128 * 1024;
const MAX_TEXT_TOTAL = 256 * 1024;
const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
export const MCP_BODY_LIMIT = 136 * MiB;

const pathSchema = z.string().min(1).max(512).describe('Relative output path such as index.html or assets/photo.png.');
const urlSchema = z.string().min(1).max(8192).describe('Directly downloadable HTTP or HTTPS file URL, including a temporary signed ChatGPT attachment URL. QuickHost downloads the original file bytes server-side.');
const fileEntries = z.array(z.union([
  z.strictObject({
    path: pathSchema,
    content: z.string().max(Math.ceil(MAX_FILE_BYTES / 3) * 4).describe('UTF-8 text, or standard padded base64 when encoding is base64.'),
    encoding: z.enum(['utf8', 'base64']).optional(),
  }),
  z.strictObject({path: pathSchema, sourceUrl: urlSchema}),
])).max(MAX_DEPLOYMENT_FILES);
const files = fileEntries.min(1).describe('Complete output files including root index.html. Across files and attachments, allow up to 256 files, 25 MiB per file, and 100 MiB total.');

const attachments = z.array(z.strictObject({
  download_url: urlSchema,
  file_id: z.string().min(1).max(1024),
  mime_type: z.string().max(100).optional(),
  file_name: z.string().max(512).optional(),
})).max(MAX_DEPLOYMENT_FILES).optional()
  .describe('Native ChatGPT file inputs for uploaded or generated files exposed to this tool. These are saved under assets/ unless attachmentPaths is supplied.');

const attachmentInputs = {
  attachments,
  attachmentPaths: z.array(pathSchema).max(MAX_DEPLOYMENT_FILES).optional()
    .describe('Optional deployment paths for each native attachment in the same order. Omit to use assets/<file_name>.'),
};

export const deploymentInputs = {
  files,
  backend: z.boolean().optional().describe('Enable the JavaScript backend using a root api.js. Defaults to the manifest or detection of api.js.'),
  storage: z.boolean().optional().describe('Set true to enable persistent per-app SQLite. Requires a root api.js and enables its backend. Redeploys retain the prior setting unless overridden by storage or app.json.'),
  ...attachmentInputs,
};

export const patchInputs = {
  upsert: fileEntries.optional().describe('Files to add or replace. Supports UTF-8, Base64, and downloadable sourceUrl files.'),
  remove: z.array(pathSchema).max(MAX_DEPLOYMENT_FILES).optional().describe('Existing file paths to delete. Directories cannot be removed.'),
  ...attachmentInputs,
};

export const readFileInputs = {
  paths: z.array(pathSchema).min(1).max(8).optional().describe('Up to eight paths to retrieve. Omit to list files.'),
  after: pathSchema.optional().describe('Cursor from the preceding file listing. Use with revision and omit paths.'),
};

type File = z.infer<typeof files>[number];
type Inputs = z.infer<z.ZodObject<typeof deploymentInputs>>;

const assetExtensions: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
  'image/svg+xml': '.svg', 'image/avif': '.avif', 'video/mp4': '.mp4', 'video/webm': '.webm',
  'font/woff': '.woff', 'font/woff2': '.woff2', 'font/ttf': '.ttf',
};

function withAttachments(files: File[], {attachments = [], attachmentPaths}: z.infer<z.ZodObject<typeof attachmentInputs>>): File[] {
  if (attachmentPaths && attachmentPaths.length !== attachments.length) {
    throw invalid('Provide one attachmentPaths entry for each native attachment.');
  }
  if (files.length + attachments.length > MAX_DEPLOYMENT_FILES) throw invalid('Deploy up to 256 files at a time.');
  return [...files, ...attachments.map((file, i) => {
    const mime = file.mime_type ?? '';
    const extension = Object.hasOwn(assetExtensions, mime) ? assetExtensions[mime] : '';
    const name = file.file_name || `attachment-${i + 1}${extension}`;
    if (!attachmentPaths && /[\\/]/.test(name)) throw invalid('Provide a relative attachment path for this file.');
    return {path: attachmentPaths?.[i] ?? 'assets/' + name, sourceUrl: file.download_url};
  })];
}

function pathKey(path: string) { return path.normalize('NFC').toLowerCase(); }

function validateFilePaths(files: string[]) {
  const paths = new Set<string>();
  for (const file of files) {
    const key = pathKey(file);
    if (paths.has(key)) throw invalid(`Duplicate deployment file "${file}".`);
    paths.add(key);
  }
  for (const path of files) {
    for (let separator = path.indexOf('/'); separator !== -1; separator = path.indexOf('/', separator + 1)) {
      const parent = path.slice(0, separator);
      const key = pathKey(parent);
      if (paths.has(key)) throw invalid(`A deployment path cannot be both a file and a directory ("${parent}").`);
    }
  }
}

export function deploymentFiles(input: Inputs): File[] {
  const all = withAttachments(input.files, input);
  for (const {path} of all) safePath(path, path !== 'api.js' && path !== 'app.json');
  validateFilePaths(all.map(file => file.path));
  if (!input.files.some(file => file.path === 'index.html')) throw invalid('Include a root index.html in files.');
  return all;
}

function checkFileAccess(path: string) {
  safePath(path, path !== 'api.js');
  if (path.split('/').some(part => /^(?:(?:secrets?|credentials?)(?:\.|$)|id_(?:rsa|dsa|ecdsa|ed25519)$)/i.test(part))
      || /\.(?:p12|pfx|jks|keystore)$/i.test(path)) {
    throw missing(`Application file "${path}" is not available.`, 'asset_not_found');
  }
}

export function patchFiles(input: z.infer<z.ZodObject<typeof patchInputs>>) {
  const upsert = withAttachments(input.upsert ?? [], input);
  const remove = input.remove ?? [];
  const paths = [...upsert.map(file => file.path), ...remove];
  if (!paths.length || paths.length > MAX_DEPLOYMENT_FILES) throw invalid('Provide between 1 and 256 file changes.');
  for (const path of paths) {
    if (path === 'app.json') throw invalid('Use deployment configuration to change app.json.');
    checkFileAccess(path);
  }
  const keys = new Set(paths.map(pathKey));
  if (keys.size !== paths.length) throw invalid('Provide each changed path once across upsert, attachments, and remove.');
  validateFilePaths(upsert.map(file => file.path));
  return {upsert, remove};
}

function decodedLength(file: Extract<File, {content: string}>) {
  if (file.encoding !== 'base64') return Buffer.byteLength(file.content);
  // Validate canonical padded base64 in bounded pieces, without making a second full-size copy.
  const {content} = file;
  const padding = content.endsWith('==') ? 2 : content.endsWith('=') ? 1 : 0;
  const end = content.length - padding;
  const tail = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(content[end - 1]);
  if (content.length % 4 || (padding && (tail < 0 || tail % (padding === 2 ? 16 : 4)))) {
    throw invalid(`Use standard padded base64 for "${file.path}".`);
  }
  for (let offset = 0; offset < end; offset += 65536) {
    if (/[^A-Za-z0-9+/]/.test(content.slice(offset, Math.min(offset + 65536, end)))) {
      throw invalid(`Use standard padded base64 for "${file.path}".`);
    }
  }
  return content.length / 4 * 3 - padding;
}

export async function buildDeploymentTree(root: string, files: File[], download: ReturnType<typeof createAssetDownloader>,
  signal: AbortSignal) {
  // Reserve inline bytes before making requests, and validate every inline file before making network calls.
  let remaining = MAX_DEPLOYMENT_BYTES;
  for (const file of files) {
    if ('sourceUrl' in file) continue;
    const bytes = decodedLength(file);
    if (bytes > MAX_FILE_BYTES) throw invalid(`"${file.path}" exceeds the 25 MiB file limit.`);
    remaining -= bytes;
  }
  if (remaining < 0) throw invalid('The deployment exceeds 100 MiB.');
  for (const file of files) {
    if (signal.aborted) throw invalid('The deployment was cancelled or exceeded its time limit.');
    const target = join(root, file.path);
    await mkdir(dirname(target), {recursive: true, mode: 0o700});
    if ('sourceUrl' in file) remaining -= await download(file, target, Math.min(MAX_FILE_BYTES, remaining), signal);
    else await writeFile(target, file.content, {encoding: file.encoding ?? 'utf8', flag: 'wx', mode: 0o600, signal});
  }
}

export async function readDeploymentFiles(tree: string, paths?: string[], after?: string) {
  if (paths && after !== undefined) throw invalid('Use after only when listing files.');
  const files = listFiles(tree).filter(({path}) => {
    try {
      checkFileAccess(path);
      return true;
    } catch (error) {
      if (error instanceof Problem) return false;
      throw error;
    }
  });
  if (!paths) {
    const page = files.filter(file => after === undefined || file.path > after)
      .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0).slice(0, LIST_PAGE + 1);
    return {files: page.slice(0, LIST_PAGE), nextAfter: page.length > LIST_PAGE ? page[LIST_PAGE - 1].path : null};
  }

  const byPath = new Map(files.map(file => [file.path, file]));
  let remaining = MAX_TEXT_TOTAL;
  const results = [];
  for (const path of new Set(paths)) {
    checkFileAccess(path);
    const file = byPath.get(path);
    if (!file) throw missing(`Application file "${path}" was not found.`, 'asset_not_found');
    const mediaType = mime(path);
    if (!/^(?:text\/|application\/(?:json|javascript|xml|manifest\+json)\b|image\/svg\+xml\b)/.test(mediaType)) {
      results.push({...file, mediaType, omitted: 'binary_or_unknown_type'});
      continue;
    }
    if (file.bytes > MAX_TEXT_FILE || file.bytes > remaining) {
      results.push({...file, mediaType, omitted: 'text_limit'});
      continue;
    }
    const data = await readFile(join(tree, path));
    let content: string;
    try { content = decoder.decode(data); }
    catch { results.push({...file, mediaType, omitted: 'non_utf8'}); continue; }
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(content)) {
      results.push({...file, mediaType, omitted: 'binary_or_unknown_type'});
      continue;
    }
    remaining -= file.bytes;
    results.push({...file, mediaType, encoding: 'utf8', content});
  }
  return {files: results};
}

export async function buildPatchedTree(source: string, changes: string, candidate: string,
  remove: string[], signal: AbortSignal) {
  const current = listFiles(source);
  const writes = listFiles(changes);
  const originals = new Set(current.map(file => file.path));
  for (const path of remove) {
    if (!originals.has(path)) throw missing(`Application file "${path}" was not found.`, 'asset_not_found');
  }
  const changed = new Set([...remove, ...writes.map(file => file.path)]);
  const retained = current.filter(file => !changed.has(file.path));
  const files = [...retained, ...writes];
  validateFilePaths(files.map(file => file.path));
  if (files.length > MAX_FILES) throw invalid('The patched deployment exceeds 1,000 files.');
  if (files.reduce((sum, file) => sum + file.bytes, 0) > MAX_DEPLOYMENT_BYTES) {
    throw invalid('The patched deployment exceeds 100 MiB.');
  }
  for (const [root, entries] of [[source, retained], [changes, writes]] as const) {
    for (const {path} of entries) {
      signal.throwIfAborted();
      const target = join(candidate, path);
      await mkdir(dirname(target), {recursive: true, mode: 0o700});
      await copyFile(join(root, path), target, constants.COPYFILE_EXCL);
    }
  }
  return {upsert: writes.map(file => file.path), remove};
}
