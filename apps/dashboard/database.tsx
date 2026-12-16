import {useEffect, useState} from 'react';
import type {FormEvent, ReactNode} from 'react';
import type {DatabaseColumn, DatabaseField, DatabasePage, DatabaseQuery, DatabaseRow, DatabaseTables,
  DatabaseValue} from '../../packages/shared/database.ts';
import {api, Dialog, ErrorText, useAction} from './ui.tsx';

type Request = <T>(body: Record<string, unknown>) => Promise<T>;
type Mode = 'browse' | 'query';

function cellText(cell: DatabaseValue) {
  if (cell === null) return 'NULL';
  if (cell.type === 'blob') return `BLOB · ${cell.bytes.toLocaleString()} B`;
  return cell.type === 'text' && cell.truncated ? cell.value + '…' : cell.value;
}

function CellGrid({columns, rows, actions}: {columns: ReactNode[]; rows: DatabaseValue[][];
  actions?: (row: number) => ReactNode}) {
  return <div className="table-wrap db-grid" tabIndex={0} role="region" aria-label="Database results">
    <table><thead><tr>{columns.map((column, i) => <th key={i} scope="col">{column}</th>)}
      {actions && <th scope="col" className="db-row-actions">Actions</th>}</tr></thead>
      <tbody>{rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}><span
        className={!cell || cell.type === 'blob' ? 'muted' : undefined} title={cellText(cell)}>
        {cellText(cell) || <span className="muted">Empty text</span>}</span></td>)}
        {actions && <td className="db-row-actions">{actions(i)}</td>}</tr>)}</tbody>
    </table>
  </div>;
}

function inputValue(cell: DatabaseValue | undefined): DatabaseField | undefined {
  if (cell === undefined) return undefined;
  if (cell === null) return {type: 'null'};
  if ((cell.type === 'blob' && cell.value === undefined) || (cell.type === 'text' && cell.truncated)) return undefined;
  return {type: cell.type, value: cell.value};
}

function RowDialog({table, columns, row, request, close, saved}: {table: string; columns: DatabaseColumn[];
  row?: DatabaseRow; request: Request; close: () => void; saved: () => void}) {
  const [values, setValues] = useState(new Map<string, DatabaseField>());
  const action = useAction();
  function change(name: string, value: DatabaseField | undefined) {
    setValues(previous => {
      const updated = new Map(previous);
      if (value) updated.set(name, value);
      else updated.delete(name);
      return updated;
    });
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void action.run(async () => {
      await request({op: row ? 'update' : 'insert', table, ref: row?.ref, values: Object.fromEntries(values)});
      saved();
    });
  }
  return <Dialog title={row ? 'Edit row' : 'Add row'} close={() => { if (!action.busy) close(); }}>
    <p className="muted mono">{table}</p>
    <form onSubmit={submit} className="db-edit">
      {columns.map((column, index) => {
        if (column.generated) return null;
        const original = inputValue(row?.cells[index]);
        const field = values.get(column.name) ?? original;
        return <fieldset key={column.name} className="db-field">
          <legend>{column.name} <span className="muted mono">{column.declaredType}{column.primaryKey ? ' · PK' : ''}</span></legend>
          <select aria-label={`${column.name} value type`} value={field?.type ?? ''}
            onChange={event => {
              const type = event.target.value as DatabaseField['type'] | '';
              change(column.name, type ? {type, value: type === 'null' ? undefined : field?.value ?? ''} : undefined);
            }}>
            {(!original || !row) && <option value="">{row ? 'Keep current value' : 'Use column default'}</option>}
            <option value="text">Text</option><option value="integer">Integer</option>
            <option value="real">Real number</option><option value="null">NULL</option><option value="blob">Base64 blob</option>
          </select>
          {field && field.type !== 'null' && <textarea aria-label={column.name} rows={field.type === 'text' ? 2 : 1}
            value={field.value ?? ''} maxLength={32768} onChange={event =>
              change(column.name, {type: field.type, value: event.target.value})} />}
          {!field && <span className="small muted">{row ? 'The current value is too large to edit in place.'
            : column.defaultValue ?? (column.required ? 'A value may be required.' : '')}</span>}
        </fieldset>;
      })}
      <ErrorText message={action.error} />
      <div className="actions">
        <button className="primary" disabled={action.busy || Boolean(row && !values.size)}>
          {action.busy ? 'Saving…' : row ? 'Save row' : 'Add row'}</button>
        <button type="button" disabled={action.busy} onClick={close}>Cancel</button>
      </div>
    </form>
  </Dialog>;
}

function DeleteRowDialog({table, row, request, close, done}: {table: string; row: DatabaseRow;
  request: Request; close: () => void; done: () => void}) {
  const action = useAction();
  return <Dialog title="Delete row" close={() => { if (!action.busy) close(); }}>
    <p>Permanently delete this row from <strong>{table}</strong>?</p>
    <ErrorText message={action.error} />
    <div className="actions db-confirm">
      <button disabled={action.busy} onClick={close}>Cancel</button>
      <button className="danger" disabled={action.busy} onClick={() => void action.run(async () => {
        await request({op: 'delete', table, ref: row.ref});
        done();
      })}>{action.busy ? 'Deleting…' : 'Delete row'}</button>
    </div>
  </Dialog>;
}

function BrowseTable({table, request, refresh}: {table: string; request: Request; refresh: number}) {
  const [offsets, setOffsets] = useState([0]);
  const [page, setPage] = useState<DatabasePage>();
  const [error, setError] = useState('');
  const [edit, setEdit] = useState<{row?: DatabaseRow}>();
  const [remove, setRemove] = useState<DatabaseRow>();
  const [generation, setGeneration] = useState(0);
  const [notice, setNotice] = useState('');
  const offset = offsets.at(-1)!;
  useEffect(() => {
    let current = true;
    setPage(undefined);
    setError('');
    void request<DatabasePage>({op: 'rows', table, offset}).then(result => {
      if (!current) return;
      if (!result.rows.length && offset > 0) setOffsets(previous => previous.slice(0, -1));
      else setPage(result);
    }).catch(error => { if (current) setError((error as Error).message); });
    return () => { current = false; };
  }, [table, offset, generation, refresh]);

  function reload(message: string) {
    setEdit(undefined);
    setRemove(undefined);
    setNotice(message);
    setGeneration(previous => previous + 1);
  }
  return <section className="panel db-content" aria-busy={!error && !page}>
    <div className="list-head"><h2 className="mono">{table}</h2>
      <button className="primary" disabled={!page} onClick={() => setEdit({})}>Add row</button></div>
    {error ? <div className="section"><ErrorText message={error} /></div> : !page ?
      <div className="empty muted">Loading rows…</div> : <>
      <CellGrid columns={page.columns.map(column => <>{column.name}
        <small className="db-column-type">{[column.declaredType, column.primaryKey ? 'PK' : '',
          column.generated ? 'Generated' : ''].filter(Boolean).join(' · ')}</small></>)}
        rows={page.rows.map(row => row.cells)}
        actions={page.rows.some(row => row.ref) ? index => {
          const row = page.rows[index];
          return row.ref ? <div className="row-actions">
            <button onClick={() => setEdit({row})}>Edit</button><button onClick={() => setRemove(row)}>Delete</button>
          </div> : <span className="muted">Read-only</span>;
        } : undefined} />
      {!page.rows.length && <div className="empty">This table has no rows.</div>}
      {page.rows.length > 0 && !page.rows.some(row => row.ref) &&
        <p className="db-foot muted small">Editing and deleting rows requires a usable row identifier.</p>}
      <div className="db-foot"><span className="muted small">{page.rows.length ? `Rows ${offset + 1}–${offset + page.rows.length}` : '0 rows'}</span>
        <div className="actions">
          <button disabled={offsets.length === 1} onClick={() => setOffsets(previous => previous.slice(0, -1))}>Previous</button>
          <button disabled={page.nextOffset === null} onClick={() => {
            if (page.nextOffset !== null) setOffsets(previous => [...previous, page.nextOffset!]);
          }}>Next</button>
        </div></div>
    </>}
    {notice && <p className="db-notice small" role="status">{notice}</p>}
    {page && edit && <RowDialog table={table} columns={page.columns} row={edit.row}
      request={request} close={() => setEdit(undefined)} saved={() => reload(edit.row ? 'Row saved.' : 'Row added.')} />}
    {remove && <DeleteRowDialog table={table} row={remove} request={request}
      close={() => setRemove(undefined)} done={() => reload('Row deleted.')} />}
  </section>;
}

function SqlConsole({sql, setSql, request}: {sql: string; setSql: (value: string) => void; request: Request}) {
  const [result, setResult] = useState<DatabaseQuery>();
  const action = useAction();
  const run = () => {
    if (action.busy || !sql.trim()) return;
    setResult(undefined);
    void action.run(async () => setResult(await request<DatabaseQuery>({op: 'query', sql})));
  };
  return <section className="panel db-content">
    <form className="section db-query" onSubmit={event => { event.preventDefault(); run(); }}>
      <label>SQL query<textarea className="mono" value={sql} onChange={event => setSql(event.target.value)}
        rows={7} maxLength={8192} spellCheck={false} placeholder="SELECT * FROM your_table LIMIT 50;"
        onKeyDown={event => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); run(); }
        }} /></label>
      <div className="actions"><button className="primary" disabled={action.busy || !sql.trim()}>
        {action.busy ? 'Running…' : 'Run query'}</button><span className="muted small">Read-only · Ctrl or ⌘ + Enter</span></div>
      <ErrorText message={action.error} />
    </form>
    {result && <><CellGrid columns={result.columns} rows={result.rows} />
      <p className="db-foot muted small" role="status">{result.rows.length.toLocaleString()} {result.rows.length === 1 ? 'row' : 'rows'}
        {result.truncated ? ' · Results truncated' : ''}</p></>}
  </section>;
}

export function DatabaseExplorer({slug}: {slug: string}) {
  const [tables, setTables] = useState<DatabaseTables>();
  const [table, setTable] = useState('');
  const [mode, setMode] = useState<Mode>('browse');
  const [sql, setSql] = useState('');
  const [refresh, setRefresh] = useState(0);
  const action = useAction();
  const request: Request = body => api('/apps/' + slug + '/database', 'POST', body);
  function load(after?: string) {
    void action.run(async () => {
      const result = await request<DatabaseTables>({op: 'tables', after});
      setTables(previous => after && previous ? {...result, tables: [...previous.tables, ...result.tables]} : result);
    });
  }
  useEffect(() => { load(); }, [slug, refresh]);
  function showQuery() {
    if (!sql && table) setSql(`SELECT * FROM "${table.replaceAll('"', '""')}" LIMIT 50;`);
    setMode('query');
  }
  return <section className="db-explorer" aria-label="SQLite database">
    <div className="db-toolbar">
      <div className="actions" role="group" aria-label="Database view">
        <button aria-pressed={mode === 'browse'} onClick={() => setMode('browse')}>Browse data</button>
        <button aria-pressed={mode === 'query'} onClick={showQuery}>SQL query</button>
      </div>
      <button className="subtle" disabled={action.busy} onClick={() => setRefresh(previous => previous + 1)}>Refresh</button>
    </div>
    <ErrorText message={action.error} />
    <div className="db-layout">
      <section className="panel db-tables" aria-label="SQLite tables">
        <h2>Tables</h2>
        {tables?.tables.length ? <ul>{tables.tables.map(name => <li key={name}><button
          aria-current={name === table ? 'true' : undefined} className="mono"
          onClick={() => { setTable(name); setMode('browse'); }}>{name}</button></li>)}</ul>
          : <p className="small muted">{action.busy ? 'Loading tables…' : tables ? 'No tables yet.' : 'Tables unavailable.'}</p>}
        {tables?.nextAfter && <button className="subtle" disabled={action.busy}
          onClick={() => load(tables.nextAfter!)}>More tables</button>}
      </section>
      {mode === 'query' ? <SqlConsole sql={sql} setSql={setSql} request={request} />
        : table ? <BrowseTable key={table} table={table} request={request} refresh={refresh} />
          : <div className="panel empty db-placeholder">{tables?.tables.length
            ? 'Select a table to see its rows.' : 'Tables appear here after the application creates them.'}</div>}
    </div>
  </section>;
}
