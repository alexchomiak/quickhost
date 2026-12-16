import {useEffect, useRef, useState} from 'react';
import type {ReactNode} from 'react';

export async function api<T>(route: string, method = 'GET', payload?: unknown): Promise<T> {
  const archive = payload instanceof Blob;
  const response = await fetch('/api/v1' + route, {method, credentials: 'same-origin',
    headers: payload === undefined ? undefined : {'Content-Type': archive ? 'application/zip' : 'application/json'},
    body: payload === undefined ? undefined : archive ? payload : JSON.stringify(payload)});
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? `QuickHost returned ${response.status}.`);
  return result as T;
}

export function ErrorText({message}: {message: string}) {
  return message ? <p className="form-error" role="alert">{message}</p> : null;
}

export function useAction() {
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

export function Dialog({title, close, children}: {title: string; close: () => void; children: ReactNode}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} aria-label={title} onCancel={event => { event.preventDefault(); close(); }}>
    <header className="dialog-head"><h2>{title}</h2><button type="button" className="icon-button" onClick={close} aria-label="Close dialog">×</button></header>
    <div className="dialog-body">{children}</div>
  </dialog>;
}
