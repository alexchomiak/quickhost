import {createHash, randomBytes, scrypt, timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import type {Store} from './store.ts';
import {invalid} from '../../packages/shared/bundle.ts';

const tokenPattern = /^[a-zA-Z0-9_-]{43}$/;
const token = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const derive = promisify((value: string, salt: Buffer, callback: (error: Error | null, derived: Buffer) => void) => {
  scrypt(value, salt, 32, {N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024}, callback);
});

export async function passwordHash(value: unknown): Promise<string> {
  if (typeof value !== 'string' || value.length < 8 || value.length > 256) {
    throw invalid('Use a password between 8 and 256 characters.');
  }
  const salt = randomBytes(16);
  return salt.toString('hex') + ':' + (await derive(value, salt)).toString('hex');
}

export async function passwordMatches(value: unknown, encoded: string | null): Promise<boolean> {
  if (typeof value !== 'string' || !value || value.length > 256 || !encoded) return false;
  const [salt, expected] = encoded.split(':');
  return timingSafeEqual(await derive(value, Buffer.from(salt, 'hex')), Buffer.from(expected, 'hex'));
}

export class Auth {
  readonly store: Store;
  constructor(store: Store) { this.store = store; }

  issue(kind: string, scope = '', lifetime = 36000) {
    const key = token();
    this.store.db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
    this.store.db.prepare('INSERT INTO sessions VALUES (?,?,?,?)')
      .run(digest(key), kind, scope, Date.now() + lifetime * 1000);
    return key;
  }

  check(key: string | undefined, kind: string, scope = '', consume = false): boolean {
    if (!key || !tokenPattern.test(key)) return false;
    const args = [digest(key), kind, scope, Date.now()] as const;
    const where = 'WHERE hash=? AND kind=? AND scope=? AND expires>?';
    return consume ? this.store.db.prepare('DELETE FROM sessions ' + where).run(...args).changes === 1
      : Boolean(this.store.db.prepare('SELECT 1 FROM sessions ' + where).get(...args));
  }

  revoke(key: string | undefined) {
    if (key && tokenPattern.test(key)) this.store.db.prepare('DELETE FROM sessions WHERE hash=?').run(digest(key));
  }

  api(key: string): boolean {
    return tokenPattern.test(key) && Boolean(this.store.db.prepare('SELECT 1 FROM tokens WHERE hash=?').get(digest(key)));
  }

  createToken(name: unknown) {
    if (typeof name !== 'string' || !name.trim() || name.length > 80) throw invalid('Give the token a name of up to 80 characters.');
    const id = randomBytes(8).toString('hex');
    const key = token();
    this.store.db.prepare('INSERT INTO tokens VALUES (?,?,?,?)').run(id, name.trim(), digest(key), Date.now());
    return {id, token: key, name: name.trim()};
  }

  listTokens() { return this.store.db.prepare('SELECT id,name,created FROM tokens ORDER BY created DESC').all(); }

  revokeToken(id: string) { return this.store.db.prepare('DELETE FROM tokens WHERE id=?').run(id).changes === 1; }
}
