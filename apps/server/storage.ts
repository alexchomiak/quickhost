import {createInterface} from 'node:readline';
import {DatabaseSync, constants} from 'node:sqlite';
import type {SQLInputValue} from 'node:sqlite';
import {MAX_DATABASE, object} from '../../packages/shared/bundle.ts';

const allowed = new Set<number>([
  constants.SQLITE_SELECT, constants.SQLITE_READ, constants.SQLITE_INSERT, constants.SQLITE_UPDATE,
  constants.SQLITE_DELETE, constants.SQLITE_CREATE_TABLE, constants.SQLITE_CREATE_INDEX,
  constants.SQLITE_CREATE_VIEW, constants.SQLITE_DROP_TABLE, constants.SQLITE_DROP_INDEX,
  constants.SQLITE_DROP_VIEW, constants.SQLITE_ALTER_TABLE, constants.SQLITE_RECURSIVE,
]);
const deniedFunctions = new Set(['load_extension', 'readfile', 'writefile', 'edit', 'fts3_tokenizer']);

function authorize(action: number, _arg1: string | null, arg2: string | null, database: string | null) {
  if (action === constants.SQLITE_FUNCTION) {
    return deniedFunctions.has(arg2?.toLowerCase() ?? '') ? constants.SQLITE_DENY : constants.SQLITE_OK;
  }
  return allowed.has(action) && (!database || database === 'main') ? constants.SQLITE_OK : constants.SQLITE_DENY;
}

function statement(db: DatabaseSync, operation: unknown, entry: Record<string, unknown>): unknown {
  const {sql, params = []} = entry;
  if (typeof sql !== 'string' || !sql.trim() || Buffer.byteLength(sql) > 8192) throw new Error('Provide one SQL statement of up to 8 KiB.');
  if (!Array.isArray(params) || params.length > 100 || params.some(value =>
      value !== null && !['string', 'number', 'boolean'].includes(typeof value))) {
    throw new Error('SQL parameters must be an array of up to 100 scalar JSON values.');
  }
  const bindings: SQLInputValue[] = params.map(value => typeof value === 'boolean' ? Number(value) : value);
  const normalized = sql.trim();
  const query = db.prepare(normalized);
  if (query.sourceSQL.trim() !== normalized) throw new Error('Provide exactly one SQL statement.');
  if (operation === 'execute') {
    if (query.columns().length) throw new Error('Use db.query for statements that return rows.');
    const result = query.run(...bindings);
    return {changes: Number(result.changes), lastInsertId: Number(result.lastInsertRowid)};
  }
  if (operation !== 'query' || !query.columns().length) throw new Error('Use db.execute for statements without rows.');
  const rows = [];
  let bytes = 0;
  for (const row of query.iterate(...bindings)) {
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (rows.length >= 500 || bytes > 240 * 1024) throw new Error('Query result exceeds 500 rows or 240 KiB.');
    rows.push(row);
  }
  return rows;
}

function operation(db: DatabaseSync, request: Record<string, unknown>): unknown {
  db.exec('SAVEPOINT capability');
  db.setAuthorizer(authorize);
  try {
    let result;
    if (request.op === 'transaction') {
      const entries = request.statements;
      if (!Array.isArray(entries) || entries.length < 1 || entries.length > 16) {
        throw new Error('A transaction takes 1 to 16 statements.');
      }
      let bytes = 0;
      result = entries.map(value => {
        const entry = object(value);
        const item = statement(db, entry.op ?? 'execute', entry);
        bytes += Buffer.byteLength(JSON.stringify(item));
        if (bytes > 240 * 1024) throw new Error('Transaction result exceeds 240 KiB.');
        return item;
      });
    } else {
      result = statement(db, request.op, request);
    }
    db.setAuthorizer(null);
    db.exec('RELEASE capability');
    return result;
  } catch (error) {
    db.setAuthorizer(null);
    if (db.isTransaction) db.exec('ROLLBACK TO capability; RELEASE capability;');
    throw error;
  }
}

const database = new DatabaseSync(process.argv[2], {
  timeout: 100, defensive: true, allowExtension: false, enableForeignKeyConstraints: true,
});
database.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA journal_mode=DELETE; PRAGMA journal_size_limit=0;');
const pageSize = Number(database.prepare('PRAGMA page_size').get()?.page_size);
database.exec(`PRAGMA max_page_count=${Math.floor(MAX_DATABASE / pageSize)}; BEGIN IMMEDIATE;`);
const limits = {length: 256 * 1024, sqlLength: 8192, column: 64, variableNumber: 100,
  exprDepth: 40, attach: 0, vdbeOp: 20000, compoundSelect: 16, triggerDepth: 0};
for (const key of Object.keys(limits) as (keyof typeof limits)[]) database.limits[key] = limits[key];

const lines = createInterface({input: process.stdin, crlfDelay: Infinity});
const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
send({ready: true});
try {
  for await (const line of lines) {
    try {
      const request = object(JSON.parse(line));
      if (request.op === 'finish') {
        if (database.isTransaction) database.exec(request.commit ? 'COMMIT' : 'ROLLBACK');
        send({ok: true});
        break;
      }
      if (!database.isTransaction) throw new Error('Database transaction was rolled back.');
      send({ok: true, result: operation(database, request)});
    } catch (error) {
      send({ok: false, error: (error as Error).message.slice(0, 240)});
    }
  }
} finally {
  database.close();
}
