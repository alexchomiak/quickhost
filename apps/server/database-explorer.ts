import {createHash} from 'node:crypto';
import {createInterface} from 'node:readline';
import {DatabaseSync, constants} from 'node:sqlite';
import type {SQLInputValue, SQLOutputValue} from 'node:sqlite';
import {MAX_DATABASE, Problem, invalid, missing, object} from '../../packages/shared/bundle.ts';
import type {DatabaseColumn, DatabaseField, DatabasePage, DatabaseQuery, DatabaseRow, DatabaseTables,
  DatabaseValue} from '../../packages/shared/database.ts';

const MAX_RESULT = 256 * 1024;
const PAGE_ROWS = 50;
const QUERY_ROWS = 200;
const MAX_FIELD = 32 * 1024;
const MAX_CELL_PREVIEW = 2048;
const readActions = new Set<number>([constants.SQLITE_SELECT, constants.SQLITE_READ, constants.SQLITE_RECURSIVE]);
const deniedFunctions = new Set(['load_extension', 'readfile', 'writefile', 'edit', 'fts3_tokenizer']);
const db = new DatabaseSync(process.argv[2], {
  readOnly: process.argv[3] !== 'write', timeout: 100, defensive: true, allowExtension: false,
  enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false,
});
db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;');
const limits = {length: 256 * 1024, sqlLength: 64 * 1024, column: 128, variableNumber: 256,
  exprDepth: 60, attach: 0, vdbeOp: 25000, compoundSelect: 20, triggerDepth: 8};
for (const key of Object.keys(limits) as (keyof typeof limits)[]) db.limits[key] = limits[key];

const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const tableList = "SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND substr(name, 1, 7) <> 'sqlite_'";
const resultBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function nameValue(value: unknown): string {
  if (typeof value !== 'string' || !value || value.includes('\0') || Buffer.byteLength(value) > 8192) {
    throw invalid('Provide a valid SQLite table name.');
  }
  return value;
}

function tables(after: unknown): DatabaseTables {
  const names: string[] = [];
  let bytes = 0;
  const cursor = after === undefined ? '' : nameValue(after);
  for (const {name} of db.prepare(tableList + ' AND name > ? ORDER BY name LIMIT 201').iterate(cursor)) {
    if (typeof name !== 'string') continue;
    bytes += resultBytes(name);
    if (names.length === 200 || bytes > MAX_RESULT) return {tables: names, nextAfter: names.at(-1)!};
    names.push(name);
  }
  return {tables: names, nextAfter: null};
}

function schema(name: unknown) {
  const table = nameValue(name);
  const found = db.prepare(tableList + ' AND name = ?').get(table);
  if (!found) throw missing('This table was not found.', 'table_not_found');
  const columns: DatabaseColumn[] = db.prepare('SELECT * FROM pragma_table_xinfo(?, ?) ORDER BY cid').all(table, 'main')
    .map(row => ({name: String(row.name), declaredType: String(row.type), primaryKey: Number(row.pk),
      required: Boolean(row.notnull), generated: Boolean(row.hidden),
      defaultValue: row.dflt_value === null ? null : String(row.dflt_value)}));
  const names = new Set(columns.map(column => column.name.toLowerCase()));
  const rowid = found.wr ? undefined : ['_rowid_', 'rowid', 'oid'].find(name => !names.has(name));
  const primary = columns.filter(column => column.primaryKey).sort((a, b) => a.primaryKey - b.primaryKey);
  const keys = rowid ? [rowid] : primary.every(column => found.wr || column.required)
    ? primary.map(column => column.name) : [];
  return {table: 'main.' + quote(table), columns, keys};
}

function asField(value: SQLOutputValue): DatabaseField {
  if (value === null) return {type: 'null'};
  if (typeof value === 'string') return {type: 'text', value};
  if (typeof value === 'bigint') return {type: 'integer', value: String(value)};
  if (typeof value === 'number') return {type: 'real', value: String(value)};
  return {type: 'blob', value: Buffer.from(value).toString('base64')};
}

function cell(value: SQLOutputValue, preview = MAX_CELL_PREVIEW): DatabaseValue {
  if (value === null) return null;
  if (typeof value === 'string') {
    return value.length > preview ? {type: 'text', value: value.slice(0, preview), truncated: true} : {type: 'text', value};
  }
  if (typeof value === 'bigint') return {type: 'integer', value: String(value)};
  if (typeof value === 'number') return {type: 'real', value: String(value)};
  return {type: 'blob', bytes: value.byteLength,
    ...(value.byteLength <= Math.min(1024, preview) ? {value: Buffer.from(value).toString('base64')} : {})};
}

function previewRow(raw: SQLOutputValue[]) {
  const cells = raw.map(value => cell(value));
  if (resultBytes(cells) <= MAX_RESULT - 16 * 1024) return cells;
  return raw.map(value => cell(value, 128));
}

function bind(raw: unknown): SQLInputValue {
  const {type, value} = object(raw);
  if (type === 'null') return null;
  if (typeof value !== 'string' || Buffer.byteLength(value) > MAX_FIELD) throw invalid('Each edited value can use up to 32 KiB.');
  if (type === 'text') return value;
  if (type === 'integer' && /^-?\d{1,19}$/.test(value)) {
    const integer = BigInt(value);
    if (integer >= -(2n ** 63n) && integer < 2n ** 63n) return integer;
  }
  if (type === 'real' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) && Number.isFinite(Number(value))) {
    return Number(value);
  }
  if (type === 'blob') {
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') === value) return bytes;
  }
  throw invalid('Use a valid integer, real number, text, padded Base64 blob, or NULL.');
}

function version(data: ReturnType<typeof schema>, row: SQLOutputValue[]) {
  return createHash('sha256').update(JSON.stringify([data.table, data.columns, data.keys, row.map(asField)])).digest('hex');
}

function prepareRows(sql: string) {
  const statement = db.prepare(sql);
  statement.setReturnArrays(true);
  statement.setReadBigInts(true);
  return statement;
}

function rows(name: unknown, start: unknown): DatabasePage {
  const data = schema(name);
  const offset = start === undefined ? 0 : start;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw invalid('Use a valid row offset.');
  const {columns, table, keys} = data;
  const keyColumns = keys.map(quote).join(', ');
  const fieldColumns = columns.map(column => quote(column.name)).join(', ');
  const query = prepareRows(`SELECT ${keys.length ? keyColumns + ', ' : ''}${fieldColumns} FROM ${table}`
    + (keys.length ? ` ORDER BY ${keyColumns}` : '') + ' LIMIT ? OFFSET ?');
  const rows: DatabaseRow[] = [];
  let bytes = 0;
  for (const raw of query.iterate(PAGE_ROWS + 1, offset) as Iterable<SQLOutputValue[]>) {
    const locator = raw.slice(0, keys.length).map(asField);
    const row: DatabaseRow = {cells: previewRow(raw.slice(keys.length))};
    if (keys.length && resultBytes(locator) <= 16 * 1024) row.ref = {keys: locator, version: version(data, raw)};
    bytes += resultBytes(row);
    if (rows.length >= PAGE_ROWS || (rows.length && bytes > MAX_RESULT)) {
      return {columns, rows, nextOffset: offset + rows.length};
    }
    rows.push(row);
  }
  return {columns, rows, nextOffset: null};
}

function query(sql: unknown): DatabaseQuery {
  if (typeof sql !== 'string' || !sql.trim() || sql.includes('\0') || Buffer.byteLength(sql) > 8192) {
    throw invalid('Provide one SQL statement of up to 8 KiB.');
  }
  db.setAuthorizer((action, _arg1, arg2, schema) => {
    const permitted = action === constants.SQLITE_FUNCTION
      ? !deniedFunctions.has(arg2?.toLowerCase() ?? '') : readActions.has(action);
    return permitted && (schema === null || schema === 'main') ? constants.SQLITE_OK : constants.SQLITE_DENY;
  });
  const statement = prepareRows(sql.trim());
  if (statement.sourceSQL.trim() !== sql.trim()) throw invalid('Run one SQL statement at a time.');
  const columns = statement.columns().map(column => column.name);
  if (!columns.length) throw invalid('Run a read-only statement that returns rows.');
  const rows: DatabaseValue[][] = [];
  let bytes = 0;
  for (const raw of statement.iterate() as Iterable<SQLOutputValue[]>) {
    const row = previewRow(raw);
    bytes += resultBytes(row);
    if (rows.length >= QUERY_ROWS || (rows.length && bytes > MAX_RESULT)) return {columns, rows, truncated: true};
    rows.push(row);
  }
  return {columns, rows, truncated: false};
}

function mutate(request: Record<string, unknown>) {
  const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size);
  db.exec(`PRAGMA max_page_count=${Math.floor(MAX_DATABASE / pageSize)}; BEGIN IMMEDIATE;`);
  const data = schema(request.table);
  const {table, columns, keys} = data;
  const writable = new Set(columns.filter(column => !column.generated).map(column => column.name));
  const entries = request.op === 'delete' ? [] : Object.entries(object(request.values));
  if (entries.some(([name]) => !writable.has(name))) throw invalid('One or more columns cannot be edited.');
  const fields = entries.map(([name]) => quote(name));
  const bindings = entries.map(([, value]) => bind(value));
  const parameters = fields.map(() => '?').join(', ');
  if (request.op === 'insert') {
    const sql = fields.length ? `INSERT INTO ${table} (${fields.join(', ')}) VALUES (${parameters})`
      : `INSERT INTO ${table} DEFAULT VALUES`;
    if (Number(db.prepare(sql).run(...bindings).changes) !== 1) {
      throw new Problem(409, 'row_not_added', 'The insert did not add a row.');
    }
  } else {
    const ref = object(request.ref);
    if (!keys.length || !Array.isArray(ref.keys) || ref.keys.length !== keys.length
        || typeof ref.version !== 'string' || !/^[a-f0-9]{64}$/.test(ref.version)) {
      throw invalid('Select an editable row from the current table.');
    }
    const locator = ref.keys.map(bind);
    const keyFields = keys.map(quote);
    const where = keyFields.map(key => `${key} IS ?`).join(' AND ');
    const fieldsToMatch = [...keyFields, ...columns.map(column => quote(column.name))].join(', ');
    const current = prepareRows(`SELECT ${fieldsToMatch} FROM ${table} WHERE ${where}`).all(...locator) as unknown as SQLOutputValue[][];
    if (current.length !== 1 || version(data, current[0]) !== ref.version) {
      throw new Problem(409, 'row_changed', 'This row changed or was removed. Refresh the table before editing it.');
    }
    const sql = request.op === 'delete' ? `DELETE FROM ${table} WHERE ${where}`
      : `UPDATE ${table} SET ${fields.map(field => field + ' = ?').join(', ')} WHERE ${where}`;
    if (request.op === 'update' && !entries.length) throw invalid('Change at least one column.');
    if (Number(db.prepare(sql).run(...bindings, ...locator).changes) !== 1) {
      throw new Problem(409, 'row_changed', 'This edit did not affect exactly one row.');
    }
  }
  db.exec('COMMIT');
  return {success: true};
}

const lines = createInterface({input: process.stdin, crlfDelay: Infinity});
try {
  for await (const line of lines) {
    try {
      const request = object(JSON.parse(line));
      const result = request.op === 'tables' ? tables(request.after) : request.op === 'rows' ? rows(request.table, request.offset)
        : request.op === 'query' ? query(request.sql)
          : ['insert', 'update', 'delete'].includes(String(request.op)) ? mutate(request) : undefined;
      if (result === undefined) throw invalid('Choose a database operation.');
      process.stdout.write(JSON.stringify({ok: true, result}) + '\n');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      const problem = error instanceof Problem ? error : new Problem(400, 'database_sql', (error as Error).message);
      process.stdout.write(JSON.stringify({ok: false, status: problem.status, code: problem.code,
        message: problem.message.slice(0, 500)}) + '\n');
    }
    break;
  }
} finally {
  db.close();
}
