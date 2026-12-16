import {randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {backendSource, checkSlug, config, defaults, invalid, isFile, manifest,
  missing, object, Problem, validateTree} from '../../packages/shared/bundle.ts';
import type {Config} from '../../packages/shared/bundle.ts';
import {listFiles, unpack} from './archive.ts';
import {passwordHash} from './auth.ts';
import type {Runtime} from './runtime.ts';

const TTL = 15 * 60 * 1000;
export interface App extends Config {
  created: string;
  deployed: string | null;
  revision: string | null;
  assetBytes: number;
  shareEpoch: string;
  passwordHash: string | null;
}

export class Store {
  readonly db: DatabaseSync;
  readonly apps: string;
  readonly databases: string;
  readonly bundles: string;
  private waiting = new Map<string, Promise<void>>();
  private extracting = 0;

  constructor(data: string) {
    const root = resolve(data);
    this.apps = join(root, 'apps');
    this.databases = join(root, 'databases');
    this.bundles = join(root, 'bundles');
    const metadata = join(root, 'metadata');
    for (const folder of [this.apps, this.databases, this.bundles, metadata]) {
      mkdirSync(folder, {recursive: true, mode: 0o700});
    }
    this.db = new DatabaseSync(join(metadata, 'quickhost.sqlite'), {timeout: 2000});
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS apps (slug TEXT PRIMARY KEY, spec TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, kind TEXT, scope TEXT, expires INTEGER);
      CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, name TEXT, hash TEXT UNIQUE, created INTEGER);
      CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY, slug TEXT, timestamp TEXT, event TEXT, detail TEXT);
      CREATE INDEX IF NOT EXISTS logs_by_app ON logs(slug, id);
    `);
    for (const slug of readdirSync(this.apps)) {
      if (statSync(join(this.apps, slug)).isDirectory()) this.prune(slug, this.get(slug)?.revision);
    }
    this.cleanBundles();
  }

  async locked<T>(slug: string, operation: () => T | Promise<T>): Promise<T> {
    const previous = this.waiting.get(slug);
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    this.waiting.set(slug, current);
    try {
      await previous;
      return await operation();
    } finally {
      if (this.waiting.get(slug) === current) this.waiting.delete(slug);
      release();
    }
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  get(slug: string): App | undefined {
    const row = this.db.prepare('SELECT spec FROM apps WHERE slug=?').get(slug);
    return row ? JSON.parse(String(row.spec)) as App : undefined;
  }

  require(slug: string): App {
    const app = this.get(slug);
    if (!app) throw missing('Application not found.', 'app_not_found');
    return app;
  }

  list(): App[] {
    return this.db.prepare('SELECT spec FROM apps ORDER BY slug').all().map(row => JSON.parse(String(row.spec)) as App);
  }

  dbPath(slug: string): string { return join(this.databases, `${slug}.sqlite`); }

  dbBytes(slug: string): number {
    const file = this.dbPath(slug);
    return [file, file + '-journal'].reduce((total, path) => total + (statSync(path, {throwIfNoEntry: false})?.size ?? 0), 0);
  }

  tree(app: App): string { return join(this.apps, app.slug, app.revision!); }

  private cleanBundles() {
    for (const folder of readdirSync(this.bundles)) {
      const path = join(this.bundles, folder);
      if (Date.now() - statSync(path).mtimeMs >= TTL) rmSync(path, {recursive: true, force: true});
    }
  }

  stage(data: Buffer, hint: string) {
    return this.stageTree(hint, root => unpack(data, root));
  }

  async stageTree(hint: string, build: (root: string) => Promise<{root: string; folder?: string}>) {
    return this.withWorkspace(async upload => {
      const extracted = await build(upload);
      if (!isFile(join(extracted.root, 'index.html'))) throw invalid('The bundle needs a root index.html.');
      const settings = manifest(extracted.root, extracted.folder || hint);
      const id = randomUUID();
      renameSync(extracted.root, join(this.bundles, id));
      return {bundle: id, config: settings, expiresIn: TTL / 1000};
    });
  }

  async withWorkspace<T>(operation: (root: string) => Promise<T>): Promise<T> {
    this.cleanBundles();
    if (this.extracting >= 2 || readdirSync(this.bundles).length >= 16) {
      throw new Problem(429, 'bundle_capacity', 'Staged bundle capacity is full. Deploy one or wait for expiry.');
    }
    const upload = mkdtempSync(join(this.bundles, 'upload-'));
    this.extracting++;
    try {
      return await operation(upload);
    } finally {
      rmSync(upload, {force: true, recursive: true});
      this.extracting--;
    }
  }

  discardBundle(bundle: string) {
    if (!/^[0-9a-f-]{36}$/.test(bundle)) throw invalid('Supply a valid staged bundle ID.');
    rmSync(join(this.bundles, bundle), {recursive: true, force: true});
  }

  private async settings(raw: Record<string, unknown>, base: Config, previous?: App) {
    const result = config(raw, base);
    if (result.storage && !result.backend) throw invalid('Enable the backend before enabling SQLite storage.');
    let hash = previous?.passwordHash ?? null;
    if (Object.hasOwn(raw, 'password') && raw.password !== '') hash = await passwordHash(raw.password);
    if (result.visibility === 'password-protected' && !hash) throw invalid('Set an application password before deploying.');
    const shareEpoch = previous && previous.visibility === result.visibility && previous.passwordHash === hash
      && previous.enabled === result.enabled ? previous.shareEpoch : randomUUID();
    return {...result, passwordHash: hash, shareEpoch};
  }

  async create(raw: Record<string, unknown>) {
    const slug = checkSlug(raw.slug);
    return this.locked(slug, async () => {
      if (this.get(slug)) throw new Problem(409, 'slug_taken', 'That slug is already in use.');
      const settings = await this.settings(raw, {...defaults(slug), slug});
      const app = {...settings, created: new Date().toISOString(), deployed: null, revision: null, assetBytes: 0};
      this.db.prepare('INSERT INTO apps VALUES (?, ?)').run(slug, JSON.stringify(app));
      return app;
    });
  }

  async deploy(slug: string, payload: Record<string, unknown>, runtime: Runtime, create: boolean,
    preserveStorage = false) {
    const bundle = payload.bundle;
    if (typeof bundle !== 'string' || !/^[0-9a-f-]{36}$/.test(bundle)) throw invalid('Supply a valid staged bundle ID.');
    const raw = object(payload.config ?? {});
    if (Object.hasOwn(raw, 'slug') && raw.slug !== slug) throw invalid('Configuration slug must match the destination.');
    return this.locked(slug, async () => {
      const previous = this.get(slug);
      if (create && previous) throw new Problem(409, 'slug_taken', 'That application exists. Use redeploy to update it.');
      if (!create && !previous) throw missing('Create the application before redeploying it.', 'app_not_found');
      const staged = join(this.bundles, bundle);
      const info = statSync(staged, {throwIfNoEntry: false});
      if (!info?.isDirectory() || Date.now() - info.mtimeMs >= TTL) throw missing('Upload the expired bundle again.', 'bundle_expired');
      const claimed = mkdtempSync(join(this.bundles, 'deploy-'));
      const tree = join(claimed, 'tree');
      renameSync(staged, tree);
      try {
        const base = manifest(tree, typeof raw.name === 'string' ? raw.name : slug,
          preserveStorage && Boolean(previous?.storage));
        const settings = await this.settings(raw, {...base, slug,
          visibility: previous?.visibility ?? base.visibility, enabled: previous?.enabled ?? base.enabled}, previous);
        return await this.activate(tree, settings, previous?.created, runtime, 'deploy');
      } catch (error) {
        if (previous && error instanceof Problem) this.log(slug, 'deploy_failed', {message: error.message});
        throw error;
      } finally {
        if (existsSync(tree)) renameSync(tree, staged);
        rmSync(claimed, {recursive: true, force: true});
      }
    });
  }

  requireRevision(slug: string, revision?: string) {
    const app = this.require(slug);
    if (!app.revision) throw missing('This application has no deployed files.', 'no_deployment');
    if (revision !== undefined && revision !== app.revision) {
      throw new Problem(409, 'revision_conflict', 'The active deployment changed. Read the current files and retry with their revision.',
        {currentRevision: app.revision});
    }
    return app;
  }

  async patch(slug: string, revision: string, tree: string, runtime: Runtime, signal: AbortSignal,
    edit: (source: string, candidate: string) => Promise<{upsert: string[]; remove: string[]}>) {
    return this.locked(slug, async () => {
      signal.throwIfAborted();
      const previous = this.requireRevision(slug, revision);
      const changes = await edit(this.tree(previous), tree);
      const app = await this.activate(tree, previous, previous.created, runtime, 'patch', changes, signal);
      return {app, changes};
    });
  }

  private async activate(tree: string, settings: Config & Pick<App, 'passwordHash' | 'shareEpoch'>,
    created: string | undefined, runtime: Runtime, event: string, details: Record<string, unknown> = {}, signal?: AbortSignal) {
    validateTree(tree, settings);
    if (settings.backend) await runtime.validate(backendSource(tree));
    signal?.throwIfAborted();
    const stamp = new Date().toISOString();
    const app = {...settings, created: created ?? stamp, deployed: stamp,
      revision: randomUUID(), assetBytes: listFiles(tree).reduce((total, file) => total + file.bytes, 0)};
    const destination = this.tree(app);
    mkdirSync(join(this.apps, app.slug), {recursive: true, mode: 0o700});
    renameSync(tree, destination);
    try {
      this.transaction(() => {
        this.save(app);
        this.log(app.slug, event, {revision: app.revision, ...details});
      });
    } catch (error) {
      renameSync(destination, tree);
      throw error;
    }
    runtime.invalidate(app.slug);
    this.prune(app.slug, app.revision);
    return app;
  }

  async update(slug: string, raw: Record<string, unknown>, runtime: Runtime) {
    if (Object.hasOwn(raw, 'slug') && raw.slug !== slug) throw invalid('Application slugs cannot be renamed.');
    return this.locked(slug, async () => {
      const previous = this.require(slug);
      const settings = await this.settings(raw, previous, previous);
      const app = {...previous, ...settings};
      if (app.revision) {
        const tree = this.tree(app);
        validateTree(tree, app);
        if (app.backend && !previous.backend) await runtime.validate(backendSource(tree));
      }
      this.transaction(() => { this.save(app); this.log(slug, 'configuration', {}); });
      if (app.backend !== previous.backend) runtime.invalidate(slug);
      return app;
    });
  }

  async delete(slug: string, purge: boolean, runtime: Runtime) {
    return this.locked(slug, () => {
      const database = this.dbPath(slug);
      if (!this.get(slug) && !(purge && existsSync(database))) throw missing('Application not found.', 'app_not_found');
      if (purge) {
        for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(database + suffix, {force: true});
      }
      this.transaction(() => {
        this.db.prepare('DELETE FROM apps WHERE slug=?').run(slug);
        this.db.prepare('DELETE FROM logs WHERE slug=?').run(slug);
        this.db.prepare('DELETE FROM sessions WHERE scope LIKE ?').run(`${slug}:%`);
      });
      runtime.invalidate(slug);
      this.prune(slug);
      return {slug, dataPreserved: existsSync(database)};
    });
  }

  private save(app: App) {
    this.db.prepare('INSERT INTO apps VALUES (?, ?) ON CONFLICT(slug) DO UPDATE SET spec=excluded.spec')
      .run(app.slug, JSON.stringify(app));
  }

  private prune(slug: string, keep?: string | null) {
    const folder = join(this.apps, slug);
    try {
      if (!keep) rmSync(folder, {recursive: true, force: true});
      else for (const child of readdirSync(folder)) {
        if (child !== keep) rmSync(join(folder, child), {recursive: true, force: true});
      }
    } catch (error) {
      process.stderr.write(`QuickHost could not prune old files for ${slug}: ${(error as Error).message}\n`);
    }
  }

  log(slug: string, event: string, detail: unknown) {
    this.db.prepare('INSERT INTO logs(slug,timestamp,event,detail) VALUES (?,?,?,?)')
      .run(slug, new Date().toISOString(), event, JSON.stringify(detail));
    this.db.prepare('DELETE FROM logs WHERE slug=? AND id < (SELECT id FROM logs WHERE slug=? ORDER BY id DESC LIMIT 1 OFFSET 199)')
      .run(slug, slug);
  }

  logs(slug: string) {
    return this.db.prepare('SELECT timestamp,event,detail FROM logs WHERE slug=? ORDER BY id DESC LIMIT 100')
      .all(slug).map(row => ({...row, detail: JSON.parse(String(row.detail)) as unknown}));
  }
}
