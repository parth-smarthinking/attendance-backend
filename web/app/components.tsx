'use client';

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, query } from '../lib/api';
import { at, display, label, type Column, type Filter, type Options, type Row } from './views';

export function Notice({ children }: { children: ReactNode }) { return children ? <p className="notice" role="alert">{children}</p> : null; }
export function Field({ title, children }: { title: string; children: ReactNode }) { return <label className="field"><span>{title}</span>{children}</label>; }
export function Empty({ text = 'No records match these filters.' }: { text?: string }) { return <div className="empty">{text}</div>; }
export function FilterBar({ filters = [], fields, options, onChange }: {
  filters?: Filter[]; fields: Record<string, string>; options: Options; onChange: (key: string, value: string) => void;
}) {
  return <div className="filters"><Field title="Search"><input type="search" value={fields.search ?? ''} onChange={event => onChange('search', event.target.value)} placeholder="Search records" /></Field>
    {filters.map(([key, title, kind]) => <Field title={title} key={key}>
      {kind === 'date' || kind === 'month' || kind === 'year'
        ? <input type={kind === 'year' ? 'number' : kind} min={kind === 'year' ? 2000 : undefined} max={kind === 'year' ? 2100 : undefined} value={fields[key] ?? ''} onChange={event => onChange(key, event.target.value)} />
        : <select multiple={key === 'reason' || key === 'status' && Array.isArray(kind) && kind.includes('PRESENT')} size={key === 'reason' || key === 'status' && Array.isArray(kind) && kind.includes('PRESENT') ? 2 : undefined}
            value={key === 'reason' || key === 'status' && Array.isArray(kind) && kind.includes('PRESENT') ? (fields[key] ?? '').split(',').filter(Boolean) : fields[key] ?? ''}
            onChange={event => onChange(key, event.currentTarget.multiple ? Array.from(event.currentTarget.selectedOptions).map(option => option.value).join(',') : event.target.value)}>
          {!Array.isArray(kind) || !kind.includes('PRESENT') && key !== 'reason' ? <option value="">All</option> : null}
          {(Array.isArray(kind) ? kind.map(value => ({ value, label: value === 'true' ? 'Yes' : value === 'false' ? 'No' : label(value) })) : options[kind]).map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>}
    </Field>)}
  </div>;
}

export function DataTable({ rows, columns, sort, onSort, actions, onFile }: {
  rows: Row[]; columns: Column[]; sort?: string; onSort?: (key: string) => void; actions?: (row: Row) => ReactNode; onFile?: (key: string) => void;
}) {
  return <div className="table-wrap"><table><thead><tr>{columns.map(([key, title, sortable]) => <th key={key}>
    {sortable && onSort ? <button className="text-btn" onClick={() => onSort(sort === sortable ? '-' + sortable : sortable)}>{title}{sort === sortable ? ' ↑' : sort === '-' + sortable ? ' ↓' : ''}</button> : title}
  </th>)}{actions && <th>Actions</th>}</tr></thead><tbody>{rows.map((row, index) => <tr key={String(row.id ?? at(row, 'user.id') ?? index)}>{columns.map(([key]) => {
    const value = at(row, key);
    return <td key={key}>{key.endsWith('_key') && value && onFile
      ? <button className="text-btn link" onClick={() => onFile(String(value))}>View</button>
      : (key === 'status' || key === 'state') && value ? <span className={'badge ' + String(value).toLowerCase()}>{display(value)}</span> : display(value)}</td>;
  })}{actions && <td><div className="actions">{actions(row)}</div></td>}</tr>)}</tbody></table>{!rows.length && <Empty />}</div>;
}

export function Dialog({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const dialog = ref.current; if (!dialog?.open) dialog?.showModal(); return () => dialog?.close(); }, []);
  return <dialog ref={ref} className="dialog" aria-label={title} onCancel={event => { event.preventDefault(); close(); }}><header><h2>{title}</h2><button onClick={close} aria-label="Close dialog" className="secondary">Close</button></header>{children}</dialog>;
}
export function SignedPhoto({ objectKey, alt }: { objectKey: string; alt: string }) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  async function load() {
    try {
      const response = await api('/files/signed-url' + query({ key: objectKey }));
      setUrl(response.data.url);
    } catch (err) { setError((err as Error).message); }
  }
  return <>{url ? <img src={url} alt={alt} /> : <button onClick={load}>Load photo</button>}<Notice>{error}</Notice></>;
}
export function Form({ children, submit, action = 'Save' }: { children: ReactNode; submit: (data: FormData) => Promise<void>; action?: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function handle(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setPending(true);
    try { await submit(new FormData(event.currentTarget)); } catch (err) { setError((err as Error).message); }
    finally { setPending(false); }
  }
  return <form className="editor" onSubmit={handle}>{children}<Notice>{error}</Notice><div><button disabled={pending}>{pending ? 'Working…' : action}</button></div></form>;
}
