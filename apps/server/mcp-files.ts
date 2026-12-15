import {mkdir, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {z} from 'zod';
import {invalid, safePath} from '../../packages/shared/bundle.ts';
import type {createAssetDownloader} from './asset-download.ts';

const MiB = 1024 ** 2;
const MAX_FILE_BYTES = 25 * MiB;
const MAX_DEPLOYMENT_BYTES = 100 * MiB;
const MAX_DEPLOYMENT_FILES = 256;
export const MCP_BODY_LIMIT = 136 * MiB;

const pathSchema = z.string().min(1).max(512).describe('Relative output path such as index.html or assets/photo.png.');
const urlSchema = z.string().min(1).max(8192).describe('Directly downloadable HTTP or HTTPS file URL, including a temporary signed ChatGPT attachment URL. QuickHost downloads the original file bytes server-side.');
const files = z.array(z.union([
  z.strictObject({
    path: pathSchema,
    content: z.string().max(Math.ceil(MAX_FILE_BYTES / 3) * 4).describe('UTF-8 text, or standard padded base64 when encoding is base64.'),
    encoding: z.enum(['utf8', 'base64']).optional(),
  }),
  z.strictObject({path: pathSchema, sourceUrl: urlSchema}),
])).min(1).max(MAX_DEPLOYMENT_FILES).describe('Complete output files including root index.html. Across files and attachments, allow up to 256 files, 25 MiB per file, and 100 MiB total.');

const attachments = z.array(z.strictObject({
  download_url: urlSchema,
  file_id: z.string().min(1).max(1024),
  mime_type: z.string().max(100).optional(),
  file_name: z.string().max(512).optional(),
})).max(MAX_DEPLOYMENT_FILES).optional()
  .describe('Native ChatGPT file inputs for uploaded or generated files exposed to this tool. These are saved under assets/ unless attachmentPaths is supplied.');

export const deploymentInputs = {
  files,
  backend: z.boolean().optional().describe('Enable the JavaScript backend using a root api.js. Defaults to the manifest or detection of api.js.'),
  storage: z.boolean().optional().describe('Set true to enable persistent per-app SQLite. Requires a root api.js and enables its backend. Redeploys retain the prior setting unless overridden by storage or app.json.'),
  attachments,
  attachmentPaths: z.array(pathSchema).max(MAX_DEPLOYMENT_FILES).optional()
    .describe('Optional deployment paths for each native attachment in the same order. Omit to use assets/<file_name>.'),
};

type File = z.infer<typeof files>[number];
type Inputs = z.infer<z.ZodObject<typeof deploymentInputs>>;

const assetExtensions: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
  'image/svg+xml': '.svg', 'image/avif': '.avif', 'video/mp4': '.mp4', 'video/webm': '.webm',
  'font/woff': '.woff', 'font/woff2': '.woff2', 'font/ttf': '.ttf',
};

export function deploymentFiles({files, attachments = [], attachmentPaths}: Inputs): File[] {
  if (attachmentPaths && attachmentPaths.length !== attachments.length) {
    throw invalid('Provide one attachmentPaths entry for each native attachment.');
  }
  if (files.length + attachments.length > MAX_DEPLOYMENT_FILES) throw invalid('Deploy up to 256 files at a time.');
  const all = [...files, ...attachments.map((file, i) => {
    const mime = file.mime_type ?? '';
    const extension = Object.hasOwn(assetExtensions, mime) ? assetExtensions[mime] : '';
    const name = file.file_name || `attachment-${i + 1}${extension}`;
    if (!attachmentPaths && /[\\/]/.test(name)) throw invalid('Provide a relative attachment path for this file.');
    return {path: attachmentPaths?.[i] ?? 'assets/' + name, sourceUrl: file.download_url};
  })];
  const paths = new Set<string>();
  for (const file of all) {
    safePath(file.path, file.path !== 'api.js' && file.path !== 'app.json');
    const key = file.path.normalize('NFC').toLowerCase();
    if (paths.has(key)) throw invalid(`Duplicate deployment file "${file.path}".`);
    paths.add(key);
  }
  for (const path of paths) {
    for (let separator = path.indexOf('/'); separator !== -1; separator = path.indexOf('/', separator + 1)) {
      if (paths.has(path.slice(0, separator))) throw invalid('A deployment path cannot be both a file and a directory.');
    }
  }
  if (!files.some(file => file.path === 'index.html')) throw invalid('Include a root index.html in files.');
  return all;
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
