export type DatabaseValue = null
  | {type: 'text'; value: string; truncated?: boolean}
  | {type: 'integer' | 'real'; value: string}
  | {type: 'blob'; bytes: number; value?: string};

export type DatabaseField = {type: 'null' | 'text' | 'integer' | 'real' | 'blob'; value?: string};
export type DatabaseColumn = {name: string; declaredType: string; primaryKey: number; required: boolean;
  generated: boolean; defaultValue: string | null};
export type DatabaseRowRef = {keys: DatabaseField[]; version: string};
export type DatabaseRow = {cells: DatabaseValue[]; ref?: DatabaseRowRef};
export type DatabasePage = {columns: DatabaseColumn[]; rows: DatabaseRow[]; nextOffset: number | null};
export type DatabaseQuery = {columns: string[]; rows: DatabaseValue[][]; truncated: boolean};
export type DatabaseTables = {tables: string[]; nextAfter: string | null};
