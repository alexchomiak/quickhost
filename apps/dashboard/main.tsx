import {useEffect, useRef, useState} from 'react';
import type {FormEvent, ReactNode} from 'react';
import {createRoot} from 'react-dom/client';
import {zipSync} from 'fflate';
import type {Config} from '../../packages/shared/bundle.ts';
import './styles.css';

type App = Config & {url: string; status: string; created: string; deployed: string | null;
  revision: string | null; assetBytes: number; databaseBytes: number; databaseLimit: number};
type Log = {timestamp: string; event: string; detail: unknown};
type AppFile = {path: string; bytes: number};
type Token = {id: string; name: string; created: number};
type Bundle = {bundle: string; config: Config};
type Section = 'Overview' | 'Configuration' | 'Files' | 'Backend logs' | 'Sharing';
type Modal = {kind: 'deploy'; app?: App} | {kind: 'draft'} | {kind: 'delete'; app: App};

const sections: Section[] = ['Overview', 'Configuration', 'Files', 'Backend logs', 'Sharing'];
const ignored = new Set(['node_modules', '__MACOSX']);
const skip = (name: string) => name.startsWith('.') || ignored.has(name);
const displayDate = (value: string | number | null) => value ? new Date(value).toLocaleString() : '—';
const visibility = (value: string) => ({public: 'Public', private: 'Private', 'password-protected': 'Password-protected'}[value] ?? value);
const bytes = (size: number) => size >= 1048576 ? `${(size / 1048576).toFixed(1)} MiB`
  : size >= 1024 ? `${(size / 1024).toFixed(1)} KiB` : `${size} B`;
const appRoute = (app: App) => '/api/v1/apps/' + app.slug;
const slugify = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 63).replace(/-$/, '');

async function api<T>(route: string, method = 'GET', payload?: unknown): Promise<T> {
  const archive = payload instanceof Blob;
  const response = await fetch('/api/v1' + route, {method, credentials: 'same-origin',
    headers: payload === undefined ? undefined : {'Content-Type': archive ? 'application/zip' : 'application/json'},
    body: payload === undefined ? undefined : archive ? payload : JSON.stringify(payload)});
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? `QuickHost returned ${response.status}.`);
  return result as T;
}

function value(form: HTMLFormElement, name: string): string {
  return String(new FormData(form).get(name) ?? '').trim();
}
function checked(form: HTMLFormElement, name: string) { return new FormData(form).has(name); }

function Badge({app}: {app: App}) {
  return <span className={'badge ' + app.status}>{app.status[0].toUpperCase() + app.status.slice(1)}</span>;
}

function AppIcon({app}: {app: App}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [app.icon, app.revision]);
  if (app.icon && app.revision && !failed) {
    return <img className="app-icon" src={appRoute(app) + '/icon'} alt="" onError={() => setFailed(true)} />;
  }
  return <span className="app-icon" aria-hidden="true">{app.name.slice(0, 2).toUpperCase()}</span>;
}

function ErrorText({message}: {message: string}) {
  return message ? <p className="form-error" role="alert">{message}</p> : null;
}

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function run(task: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try { await task(); } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }
  return {busy, error, run};
}

function Login({done}: {done: () => void}) {
  const action = useAction();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const password = new FormData(event.currentTarget).get('password');
    void action.run(async () => { await api('/session', 'POST', {password}); done(); });
  }
  return <main className="login"><section className="login-card panel">
    <div className="brand"><span className="mark" aria-hidden="true">ϟ</span>QuickHost</div>
    <h1>Sign in</h1><p className="muted">Manage your applications and deployments.</p>
    <form onSubmit={submit}>
      <label>Administrator password<input name="password" type="password" autoComplete="current-password" maxLength={256} autoFocus required /></label>
      <ErrorText message={action.error} />
      <button className="primary" disabled={action.busy}>Sign in <span aria-hidden="true">→</span></button>
    </form>
  </section></main>;
}

function AppList({apps, navigate, deploy, draft, copy}: {apps: App[]; navigate: (path: string) => void;
  deploy: () => void; draft: () => void; copy: (text: string) => void}) {
  const [filter, setFilter] = useState('');
  const matches = apps.filter(app => [app.name, app.slug, app.description].join(' ').toLowerCase().includes(filter.toLowerCase()));
  return <>
    <header className="topline">
      <div className="title"><h1>Applications</h1><p>Deploy and manage your hosted applications.</p></div>
      <div className="actions"><button onClick={draft}>Create draft</button><button className="primary" onClick={deploy}>＋ Deploy application</button></div>
    </header>
    <dl className="summary">
      <div className="metric panel"><dt>Applications</dt><dd>{apps.length}</dd></div>
      <div className="metric panel"><dt>Live deployments</dt><dd>{apps.filter(app => app.status === 'deployed').length}</dd></div>
      <div className="metric panel"><dt>Storage used</dt><dd>{bytes(apps.reduce((sum, app) => sum + app.assetBytes + app.databaseBytes, 0))}</dd></div>
    </dl>
    <section className="panel">
      <div className="list-head"><h2>All applications</h2>
        <input type="search" aria-label="Filter applications" placeholder="Filter apps" value={filter} onChange={event => setFilter(event.target.value)} />
      </div>
      {matches.length ? <div className="table-wrap app-table"><table>
        <thead><tr><th>Application</th><th>Status</th><th>Visibility</th><th>Runtime</th><th>Created</th><th>Last deployment</th><th>Usage</th><th aria-label="Actions" /></tr></thead>
        <tbody>{matches.map(app => <tr key={app.slug}>
          <td><div className="app-cell"><AppIcon app={app} /><div>
            <a href={'/apps/' + app.slug} onClick={event => { event.preventDefault(); navigate('/apps/' + app.slug); }}>{app.name}</a>
            <p className="muted small">{app.description || new URL(app.url).host}</p>
            {app.description && <p className="small"><a href={app.url} target="_blank" rel="noreferrer">{new URL(app.url).host}</a></p>}
          </div></div></td>
          <td data-label="Status"><Badge app={app} /></td><td data-label="Visibility">{visibility(app.visibility)}</td>
          <td data-label="Runtime">{app.storage ? 'Backend · SQLite' : app.backend ? 'Backend' : 'Static'}</td>
          <td data-label="Created">{displayDate(app.created)}</td><td data-label="Last deployment">{displayDate(app.deployed)}</td>
          <td data-label="Usage">{bytes(app.assetBytes + app.databaseBytes)}</td>
          <td><div className="row-actions"><button onClick={() => copy(app.url)}>Copy URL</button>
            {app.status === 'deployed' && <a className="button" href={app.url} target="_blank" rel="noreferrer">Open ↗</a>}</div></td>
        </tr>)}</tbody></table></div> : <div className="empty">
        <h3>{filter ? 'No matching applications' : 'No applications yet'}</h3>
        <p>{filter ? 'Try a different name or slug.' : 'Drop a folder or ZIP to create your first deployment.'}</p>
        {!filter && <button className="primary" onClick={deploy}>Deploy application</button>}
      </div>}
    </section>
  </>;
}

function Card({title, children}: {title: string; children: ReactNode}) {
  return <section className="panel section"><h2>{title}</h2>{children}</section>;
}

function Data({values}: {values: [string, ReactNode][]}) {
  return <dl className="detail-data">{values.map(([key, entry]) =>
    <div className="datum" key={key}><dt>{key}</dt><dd>{entry}</dd></div>)}</dl>;
}

function VisibilitySelect({initial, change}: {initial: string; change?: (value: string) => void}) {
  return <label>Visibility<select name="visibility" defaultValue={initial} onChange={event => change?.(event.target.value)}>
    <option value="public">Public</option><option value="password-protected">Password-protected</option><option value="private">Private</option>
  </select></label>;
}

function ConfigFields({initial, slug = false}: {initial: Config; slug?: boolean}) {
  return <>
    <div className="field-grid">
      <label>Name<input name="name" defaultValue={initial.name} maxLength={100} required /></label>
      {slug && <label>Slug<input name="slug" defaultValue={initial.slug} maxLength={63} required /></label>}
      <label>Entrypoint<input name="entrypoint" defaultValue={initial.entrypoint} maxLength={512} required /></label>
      <label>Version<input name="version" defaultValue={initial.version} maxLength={50} placeholder="1.0.0" /></label>
      <label>Icon path<input name="icon" defaultValue={initial.icon} maxLength={512} placeholder="assets/icon.png" /></label>
    </div>
    <label>Description<textarea name="description" defaultValue={initial.description} maxLength={500} rows={2} /></label>
    <div className="actions checks"><label><input name="backend" type="checkbox" defaultChecked={initial.backend} /> Backend</label>
      <label><input name="storage" type="checkbox" defaultChecked={initial.storage} /> SQLite storage</label></div>
  </>;
}

function fields(form: HTMLFormElement) {
  return {name: value(form, 'name'), description: value(form, 'description'), icon: value(form, 'icon'),
    version: value(form, 'version'), entrypoint: value(form, 'entrypoint'), backend: checked(form, 'backend'), storage: checked(form, 'storage')};
}

function Detail({app, navigate, modal, update, copy}: {app: App; navigate: (path: string) => void; modal: (value: Modal) => void;
  update: (settings: Partial<Config> & {password?: string}) => Promise<void>; copy: (text: string) => void}) {
  const [section, setSection] = useState<Section>('Overview');
  const [sharing, setSharing] = useState<string>(app.visibility);
  const [logs, setLogs] = useState<Log[]>([]);
  const [files, setFiles] = useState<AppFile[]>([]);
  const [dataError, setDataError] = useState('');
  const action = useAction();
  const load = async () => {
    try {
      setDataError('');
      if (section === 'Files') setFiles((await api<{files: AppFile[]}>(`/apps/${app.slug}/files`)).files);
      if (section === 'Backend logs') setLogs((await api<{logs: Log[]}>(`/apps/${app.slug}/logs`)).logs);
    } catch (error) { setDataError((error as Error).message); }
  };
  useEffect(() => { void load(); }, [section, app.slug, app.revision]);
  function submit(event: FormEvent<HTMLFormElement>, sharingOnly: boolean) {
    event.preventDefault();
    const form = event.currentTarget;
    const settings = sharingOnly ? {visibility: value(form, 'visibility') as Config['visibility'],
      password: String(new FormData(form).get('password') ?? '')} : fields(form);
    void action.run(async () => { await update(settings); if (sharingOnly) form.reset(); });
  }
  return <>
    <a className="back" href="/" onClick={event => { event.preventDefault(); navigate('/'); }}>← Applications</a>
    <header className="topline"><div className="app-title"><AppIcon app={app} />
      <div className="title"><h1>{app.name}</h1><p>{app.description || new URL(app.url).host}</p></div></div>
      <div className="actions">
        <button onClick={() => copy(app.url)}>Copy URL</button>
        {app.status === 'deployed' && <><a className="button" href={'/access/' + app.slug} target="_blank" rel="noreferrer">Preview</a>
          <a className="button" href={app.url} target="_blank" rel="noreferrer">Open ↗</a></>}
        <button className="primary" onClick={() => modal({kind: 'deploy', app})}>{app.revision ? 'Redeploy' : 'Deploy application'}</button>
      </div>
    </header>
    <nav className="tabs" aria-label="Application sections">{sections.map(item =>
      <button key={item} aria-pressed={section === item} onClick={() => setSection(item)}>{item}</button>)}</nav>
    <ErrorText message={action.error || dataError} />
    {section === 'Overview' && <div className="sections">
      <Card title="Deployment"><Data values={[
        ['Status', <Badge app={app} />], ['URL', <a href={app.url} target="_blank" rel="noreferrer">{app.url}</a>],
        ['Created', displayDate(app.created)], ['Deployed', displayDate(app.deployed)], ['Revision', <code>{app.revision ?? '—'}</code>],
        ['Assets', bytes(app.assetBytes)], ['Visibility', visibility(app.visibility)],
      ]} /></Card>
      <Card title="Runtime and storage"><Data values={[
        ['Backend', app.backend ? 'Enabled' : 'Disabled'], ['SQLite storage', app.storage ? 'Enabled' : 'Disabled'],
        ['Database usage', bytes(app.databaseBytes)], ['Database limit', bytes(app.databaseLimit)],
      ]} /></Card>
      <Card title="Availability"><div className="actions"><button disabled={action.busy} onClick={() => void action.run(() => update({enabled: !app.enabled}))}>
        {app.enabled ? 'Disable application' : 'Enable application'}</button>
        <button className="danger" onClick={() => modal({kind: 'delete', app})}>Delete application</button></div></Card>
    </div>}
    {section === 'Configuration' && <Card title="Application settings"><form onSubmit={event => submit(event, false)}>
      <ConfigFields initial={app} /><button className="primary" disabled={action.busy}>Save configuration</button>
    </form></Card>}
    {section === 'Sharing' && <Card title="Access settings"><form onSubmit={event => submit(event, true)}>
      <VisibilitySelect initial={app.visibility} change={setSharing} />
      {sharing === 'password-protected' && <label>Application password<input type="password" name="password" minLength={8} maxLength={256}
        autoComplete="new-password" required={app.visibility !== 'password-protected'} placeholder={app.visibility === 'password-protected' ? 'Leave blank to keep current password' : ''} /></label>}
      <button className="primary" disabled={action.busy}>Save sharing settings</button>
    </form></Card>}
    {section === 'Files' && <section className="panel">
      <div className="list-head"><h2>Deployment files</h2>{app.revision && <a className="button" href={appRoute(app) + '/source'}>Download ZIP</a>}</div>
      {files.length ? <div className="table-wrap"><table><thead><tr><th>Path</th><th>Size</th></tr></thead>
        <tbody>{files.map(file => <tr key={file.path}><td className="file-name mono">{file.path}</td><td>{bytes(file.bytes)}</td></tr>)}</tbody>
      </table></div> : <div className="empty">No files available.</div>}
    </section>}
    {section === 'Backend logs' && <section className="panel">
      <div className="list-head"><h2>Recent events</h2><button onClick={() => void load()}>Refresh</button></div>
      {logs.length ? <div className="table-wrap"><table><thead><tr><th>Time</th><th>Event</th><th>Details</th></tr></thead>
        <tbody>{logs.map((log, index) => <tr key={log.timestamp + index}><td>{displayDate(log.timestamp)}</td><td>{log.event}</td>
          <td><pre className="log-detail mono">{JSON.stringify(log.detail, null, 2)}</pre></td></tr>)}</tbody>
      </table></div> : <div className="empty">No events recorded.</div>}
    </section>}
  </>;
}

function tokenSectionHeader() {
  return <header className="topline"><div className="title"><h1>API tokens</h1>
    <p>Give the QuickHost CLI or an automation access to the deployment API.</p></div></header>;
}

function Tokens({copy}: {copy: (text: string) => void}) {
  const [tokens, setTokens] = useState<Token[]>([]);
  const [secret, setSecret] = useState('');
  const action = useAction();
  const fetchTokens = async () => { setTokens((await api<{tokens: Token[]}>('/tokens')).tokens); };
  useEffect(() => { void action.run(fetchTokens); }, []);
  return <>{tokenSectionHeader()}<Card title="Create a token">
    <form className="tokens-form" onSubmit={event => {
      event.preventDefault();
      const form = event.currentTarget;
      const name = value(form, 'name');
      void action.run(async () => {
        setSecret((await api<{token: string}>('/tokens', 'POST', {name})).token);
        form.reset();
        await fetchTokens();
      });
    }}><label>Token name<input name="name" required maxLength={80} placeholder="Deployment agent" /></label>
      <button className="primary" disabled={action.busy}>Create token</button>
    </form>
    <ErrorText message={action.error} />
    {secret && <div className="panel section token-output"><p>Copy this token now. QuickHost displays it once.</p>
      <code>{secret}</code><div className="actions"><button onClick={() => copy(secret)}>Copy token</button>
        <button onClick={() => setSecret('')}>Dismiss</button></div></div>}
  </Card>
  <section className="panel token-list"><div className="list-head"><h2>Active tokens</h2></div>
    {tokens.length ? <div className="table-wrap"><table><thead><tr><th>Name</th><th>Created</th><th aria-label="Actions" /></tr></thead>
      <tbody>{tokens.map(token => <tr key={token.id}><td>{token.name}</td><td>{displayDate(token.created)}</td>
        <td><button disabled={action.busy} onClick={() => void action.run(async () => {
          if (window.confirm(`Revoke ${token.name}?`)) { await api('/tokens/' + token.id, 'DELETE'); setSecret(''); await fetchTokens(); }
        })}>Revoke</button></td></tr>)}</tbody></table></div> : <div className="empty">No API tokens.</div>}
  </section></>;
}

function Dialog({title, close, children}: {title: string; close: () => void; children: ReactNode}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} aria-label={title} onCancel={event => { event.preventDefault(); close(); }}>
    <header className="dialog-head"><h2>{title}</h2><button type="button" className="icon-button" onClick={close} aria-label="Close dialog">×</button></header>
    <div className="dialog-body">{children}</div>
  </dialog>;
}

type LocalFile = {path: string; file: File};
async function visit(entry: FileSystemEntry): Promise<LocalFile[]> {
  if (skip(entry.name)) return [];
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    return [{path: entry.fullPath.slice(1), file}];
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  const result: LocalFile[] = [];
  for (;;) {
    const children = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (!children.length) return result;
    for (const child of children) {
      result.push(...await visit(child));
      if (result.length > 1000) throw new Error('The folder contains more than 1,000 files.');
    }
  }
}

async function zipFolder(files: LocalFile[]): Promise<Blob> {
  const visible = files.filter(file => !file.path.split('/').some(skip));
  if (!visible.length || visible.length > 1000) throw new Error('Select a folder with 1 to 1,000 files.');
  if (visible.reduce((sum, item) => sum + item.file.size, 0) > 64 * 1024 * 1024) throw new Error('The folder exceeds 64 MiB.');
  const payload: Record<string, Uint8Array> = Object.create(null);
  for (const item of visible) payload[item.path] = new Uint8Array(await item.file.arrayBuffer());
  const packed = zipSync(payload, {level: 5});
  if (packed.byteLength > 32 * 1024 * 1024) throw new Error('The ZIP exceeds 32 MiB.');
  return new Blob([Uint8Array.from(packed)], {type: 'application/zip'});
}

function Deploy({current, close, done}: {current?: App; close: () => void; done: (app: App) => void}) {
  const [bundle, setBundle] = useState<Bundle>();
  const [sharing, setSharing] = useState<string>('public');
  const [dragging, setDragging] = useState(false);
  const folder = useRef<HTMLInputElement>(null);
  const zip = useRef<HTMLInputElement>(null);
  const action = useAction();
  function stage(load: () => Promise<Blob>, name: string) {
    setBundle(undefined);
    return action.run(async () => {
      const file = await load();
      if (file.size > 32 * 1024 * 1024) throw new Error('The ZIP exceeds 32 MiB.');
      const next = await api<Bundle>('/bundles?name=' + encodeURIComponent(name), 'POST', file);
      setSharing(current?.visibility ?? next.config.visibility);
      setBundle(next);
    });
  }
  function folderFiles(files: File[]) {
    return files.map(file => ({path: file.webkitRelativePath || file.name, file}));
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!bundle) return;
    const form = event.currentTarget;
    const config = {...fields(form), slug: current?.slug ?? value(form, 'slug'), visibility: value(form, 'visibility'),
      password: String(new FormData(form).get('password') ?? '')};
    void action.run(async () => done(await api<App>(current ? '/apps/' + current.slug + '/deploy' : '/deploy',
      'POST', {bundle: bundle.bundle, config})));
  }
  return <Dialog title={current?.revision ? 'Redeploy ' + current.name : 'Deploy application'} close={close}>
    <div className={'drop-zone' + (dragging ? ' dragging' : '')}
      onDragOver={event => { event.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={event => {
        event.preventDefault(); setDragging(false);
        if (action.busy) return;
        const entries = Array.from(event.dataTransfer.items).map(item => item.webkitGetAsEntry?.()).filter(Boolean) as FileSystemEntry[];
        const files = Array.from(event.dataTransfer.files);
        if (files.length === 1 && /\.zip$/i.test(files[0].name)) {
          void stage(async () => files[0], files[0].name.replace(/\.zip$/i, ''));
        } else if (entries.length) {
          void stage(async () => zipFolder((await Promise.all(entries.map(visit))).flat()), entries[0].name);
        } else if (files.length) {
          void stage(async () => zipFolder(folderFiles(files)), files[0].name);
        }
      }}>
      <span className="upload-icon" aria-hidden="true">↑</span><strong>Drop an application folder or ZIP</strong>
      <span className="muted">Select the folder containing index.html.</span>
      <div className="actions center"><button disabled={action.busy} onClick={() => folder.current?.click()}>Choose folder</button>
        <button disabled={action.busy} onClick={() => zip.current?.click()}>Choose ZIP</button></div>
      <input type="file" ref={folder} {...{webkitdirectory: ''}} multiple hidden onChange={event => {
        const files = folderFiles(Array.from(event.target.files ?? []));
        if (files.length) void stage(async () => zipFolder(files), files[0].path.split('/')[0]);
        event.target.value = '';
      }} />
      <input type="file" ref={zip} accept=".zip,application/zip" hidden onChange={event => {
        const file = event.target.files?.[0];
        if (file) void stage(async () => file, file.name.replace(/\.zip$/i, ''));
        event.target.value = '';
      }} />
    </div>
    <p className="muted" aria-live="polite">{action.busy ? 'Working…' : bundle ? 'Bundle ready to deploy.' : ''}</p>
    <ErrorText message={action.error} />
    {bundle && <form onSubmit={submit}>
      <ConfigFields initial={bundle.config} slug={!current} />
      <VisibilitySelect initial={sharing} change={setSharing} />
      {sharing === 'password-protected' && <label>Application password<input name="password" type="password"
        autoComplete="new-password" minLength={8} maxLength={256} required={current?.visibility !== 'password-protected'} /></label>}
      <button className="primary" disabled={action.busy}>Deploy application <span aria-hidden="true">→</span></button>
    </form>}
  </Dialog>;
}

function CreateDraft({close, done}: {close: () => void; done: (app: App) => void}) {
  const [slug, setSlug] = useState('');
  const [edited, setEdited] = useState(false);
  const action = useAction();
  return <Dialog title="Create a draft" close={close}>
    <form onSubmit={event => {
      event.preventDefault();
      const form = event.currentTarget;
      const payload = {slug: value(form, 'slug'), name: value(form, 'name'), description: value(form, 'description')};
      void action.run(async () => done(await api<App>('/apps', 'POST', payload)));
    }}>
      <label>Name<input name="name" required maxLength={100} onChange={event => { if (!edited) setSlug(slugify(event.target.value)); }} /></label>
      <label>Slug<input name="slug" required value={slug} maxLength={63} onChange={event => { setEdited(true); setSlug(event.target.value); }} /></label>
      <label>Description<textarea name="description" maxLength={500} rows={2} /></label>
      <ErrorText message={action.error} /><button className="primary" disabled={action.busy}>Create draft</button>
    </form>
  </Dialog>;
}

function DeleteApp({app, close, done}: {app: App; close: () => void; done: () => void}) {
  const action = useAction();
  return <Dialog title="Delete application" close={close}><form onSubmit={event => {
    event.preventDefault();
    const purge = checked(event.currentTarget, 'purge');
    void action.run(async () => { await api(`/apps/${app.slug}?purgeData=${purge}`, 'DELETE'); done(); });
  }}>
    <p>Delete the deployment for <strong>{app.name}</strong>? SQLite data is retained by default.</p>
    <label className="checks"><input name="purge" type="checkbox" /> Permanently delete SQLite data</label>
    <ErrorText message={action.error} /><div className="actions"><button type="button" onClick={close}>Cancel</button>
      <button className="danger" disabled={action.busy}>Delete application</button></div>
  </form></Dialog>;
}

function Dashboard() {
  const [user, setUser] = useState<boolean | null>(null);
  const [path, setPath] = useState(location.pathname);
  const [apps, setApps] = useState<App[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [modal, setModal] = useState<Modal>();
  const [notice, setNotice] = useState('');
  const [startup, setStartup] = useState('');
  const timer = useRef<number>(0);
  const navigate = (next: string) => { history.pushState({}, '', next); setPath(next); setModal(undefined); };
  const announce = (message: string) => {
    clearTimeout(timer.current); setNotice(message);
    timer.current = window.setTimeout(() => setNotice(''), 4500);
  };
  const copy = (text: string) => { void navigator.clipboard.writeText(text).then(() => announce('Copied to clipboard.'))
    .catch(() => announce('Clipboard access failed.')); };
  const load = async () => { setApps((await api<{apps: App[]}>('/apps')).apps); setLoaded(true); };
  const accept = (changed: App) => {
    setApps(items => [...items.filter(app => app.slug !== changed.slug), changed].sort((a, b) => a.slug.localeCompare(b.slug)));
    navigate('/apps/' + changed.slug);
    announce(changed.status === 'draft' ? 'Draft created.' : `Deployed at ${changed.url}`);
  };
  useEffect(() => {
    const pop = () => setPath(location.pathname);
    window.addEventListener('popstate', pop);
    void api<{authenticated: boolean}>('/session').then(response => setUser(response.authenticated))
      .catch(error => setStartup((error as Error).message));
    return () => { window.removeEventListener('popstate', pop); clearTimeout(timer.current); };
  }, []);
  useEffect(() => {
    if (user && (path === '/' || !loaded)) void load().catch(error => {
      if (loaded) announce((error as Error).message);
      else setStartup((error as Error).message);
    });
  }, [user, path]);
  if (startup) return <main className="login"><section className="panel login-card"><h1>QuickHost</h1><ErrorText message={startup} />
    <button onClick={() => location.reload()}>Retry</button></section></main>;
  if (user === null) return <main className="login" aria-busy="true"><div className="brand"><span className="mark">ϟ</span>QuickHost</div></main>;
  if (!user) return <Login done={() => {
    const access = new URLSearchParams(location.search).get('access');
    if (access && /^[a-z0-9-]+$/.test(access)) location.assign('/access/' + access);
    else setUser(true);
  }} />;
  const selected = apps.find(item => path === '/apps/' + item.slug);
  return <div className="shell">
    <aside className="sidebar">
      <a className="brand" href="/" onClick={event => { event.preventDefault(); navigate('/'); }}>
        <span className="mark" aria-hidden="true">ϟ</span>QuickHost</a>
      <nav aria-label="Main">
        <button aria-current={path !== '/tokens' ? 'page' : undefined} onClick={() => navigate('/')}><span className="nav-icon" aria-hidden="true">▦</span> Applications</button>
        <button aria-current={path === '/tokens' ? 'page' : undefined} onClick={() => navigate('/tokens')}><span className="nav-icon" aria-hidden="true">⌘</span> API tokens</button>
      </nav>
      <button className="logout" onClick={() => void api('/session', 'DELETE').then(() => {
        navigate('/'); setUser(false); setApps([]); setLoaded(false);
      }).catch(error => announce((error as Error).message))}><span className="nav-icon" aria-hidden="true">↪</span> Sign out</button>
    </aside>
    <main className="main">
      {path === '/tokens' ? <Tokens copy={copy} /> : selected ? <Detail key={selected.slug} app={selected} navigate={navigate}
        modal={setModal} copy={copy} update={async settings => {
          const changed = await api<App>('/apps/' + selected.slug, 'PATCH', settings);
          setApps(items => items.map(app => app.slug === changed.slug ? changed : app)); announce('Settings saved.');
        }} /> : path.startsWith('/apps/') && loaded ? <Card title="Application not found"><button onClick={() => navigate('/')}>Back to applications</button></Card>
        : loaded ? <AppList apps={apps} navigate={navigate} copy={copy} deploy={() => setModal({kind: 'deploy'})}
          draft={() => setModal({kind: 'draft'})} /> : <p className="muted" aria-live="polite">Loading applications…</p>}
    </main>
    {notice && <div className="notice" role="status">{notice}</div>}
    {modal?.kind === 'deploy' && <Deploy current={modal.app} close={() => setModal(undefined)} done={accept} />}
    {modal?.kind === 'draft' && <CreateDraft close={() => setModal(undefined)} done={accept} />}
    {modal?.kind === 'delete' && <DeleteApp app={modal.app} close={() => setModal(undefined)} done={() => {
      setApps(items => items.filter(app => app.slug !== modal.app.slug)); navigate('/'); announce('Application deleted.');
    }} />}
  </div>;
}

createRoot(document.getElementById('root')!).render(<Dashboard />);
