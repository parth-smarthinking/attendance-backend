'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, download, query, raw, renew, session } from '../lib/api';
import { DataTable, Dialog, Empty, Field, FilterBar, Form, Notice, SignedPhoto } from './components';
import { BulkImport, DayDetail, PersonEditor, RecordEditor, SiteEditor } from './editors';
import { at, dateNow, defaults, display, label, reports, views, type Column, type Options, type Row } from './views';

type User = { id: string; full_name: string; role: 'SUPER_ADMIN' | 'ADMIN' | 'MANAGER' };
type Selection = { type: 'person' | 'site' | 'shift' | 'holiday' | 'department' | 'day' | 'photo' | 'details' | 'device'; row: Row; action?: string };
const emptyOptions: Options = { users: [], sites: [], shifts: [], departments: [] };
const metrics: [string, string, string?][] = [
  ['total_tracked', 'Tracked'], ['checked_in', 'Checked in', 'CHECKED_IN'], ['late', 'Late', 'LATE'],
  ['not_yet_in', 'Not yet in', 'NOT_YET_IN'], ['checked_out', 'Checked out', 'CHECKED_OUT'],
  ['absent', 'Absent', 'ABSENT'], ['off', 'Week off / Holiday', 'OFF'], ['blocked_attempts', 'Blocked attempts'],
];
const links = [
  ['today', 'Today', '◷'], ['attendance', 'Attendance', '▦'], ['punches', 'Punches', '↳'], ['blocked', 'Blocked attempts', '◉'],
  ['users', 'People', '◎'], ['import', 'Bulk import', '⇧'], ['devices', 'Devices', '▤'],
  ['sites', 'Sites', '◇'], ['shifts', 'Shifts', '◫'], ['holidays', 'Holidays', '□'], ['departments', 'Departments', '▱'],
  ['reports', 'Reports', '▥'], ['settings', 'Settings', '⚙'], ['audit', 'Audit log', '≡'],
];
const pageSize = 20;

function Login({ done }: { done: () => Promise<void> }) {
  const [challenge, setChallenge] = useState('');
  return <main className="login"><div className="login-brand"><span className="logo">A</span><span>Attendance</span></div>
    <section className="login-card"><h1>{challenge ? 'Verify your sign-in' : 'Admin sign-in'}</h1>
      <Form action={challenge ? 'Verify code' : 'Sign in'} submit={async fields => {
        const result = challenge
          ? await session('mfa', { mfa_token: challenge, otp: String(fields.get('otp')) })
          : await session('login', { email: String(fields.get('email')), password: String(fields.get('password')) });
        if (result.mfa_required) setChallenge(result.mfa_token);
        else await done();
      }}>
        {challenge ? <Field title="SMS code"><input name="otp" autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} required autoFocus /></Field> : <>
          <Field title="Email"><input name="email" type="email" autoComplete="username" required autoFocus /></Field>
          <Field title="Password"><input name="password" type="password" autoComplete="current-password" required /></Field>
        </>}
      </Form>
      {challenge && <button className="secondary" onClick={() => setChallenge('')}>Back to sign-in</button>}
    </section>
  </main>;
}

export default function Page() {
  const [user, setUser] = useState<User>();
  const [ready, setReady] = useState(false);
  const [view, setView] = useState('today');
  const [sidebar, setSidebar] = useState(false);
  const loadUser = useCallback(async () => setUser((await api('/auth/me')).data), []);
  useEffect(() => {
    let live = true;
    renew().then(async success => { if (live && success) await loadUser(); }).catch(() => undefined).finally(() => { if (live) setReady(true); });
    const route = () => setView(location.hash.slice(1) || 'today');
    route();
    window.addEventListener('hashchange', route);
    return () => { live = false; window.removeEventListener('hashchange', route); };
  }, [loadUser]);
  if (!ready) return <main className="login"><p role="status">Loading attendance…</p></main>;
  if (!user) return <Login done={loadUser} />;
  const admin = user.role !== 'MANAGER';
  const allowed = links.filter(([id]) => (admin || !views[id]?.admin && id !== 'import' && id !== 'settings') && (id !== 'settings' || user.role === 'SUPER_ADMIN'));
  const selected = allowed.some(([id]) => id === view) ? view : 'today';
  return <div className="workspace">
    <aside className={'sidebar ' + (sidebar ? 'opened' : '')}>
      <a className="brand" href="#today"><span className="logo">A</span><span>Attendance</span></a>
      <nav aria-label="Administration">{allowed.map(([id, title, glyph]) => <a onClick={() => setSidebar(false)} className={selected === id ? 'selected' : ''} href={'#' + id} key={id}><span aria-hidden>{glyph}</span>{title}</a>)}</nav>
      <div className="account"><div><strong>{user.full_name}</strong><small>{label(user.role)}</small></div>
        <button className="text-btn" onClick={() => { session('logout').catch(() => undefined).finally(() => setUser(undefined)); }}>Sign out</button></div>
    </aside>
    <main className="content">
      <header className="topline"><button className="secondary menu" onClick={() => setSidebar(!sidebar)} aria-label="Toggle menu">☰</button><span>{new Intl.DateTimeFormat('en-IN', { dateStyle: 'full', timeZone: 'Asia/Kolkata' }).format(new Date())}</span></header>
      <Workspace key={user.id} selected={selected} user={user} />
    </main>
  </div>;
}

function Workspace({ selected, user }: { selected: string; user: User }) {
  const admin = user.role !== 'MANAGER';
  const [options, setOptions] = useState(emptyOptions);
  const [optionsRevision, setOptionsRevision] = useState(0);
  const refreshOptions = () => setOptionsRevision(value => value + 1);
  useEffect(() => {
    let mounted = true;
    async function read(resource: keyof Options) {
      const out: Options[typeof resource] = [];
      for (let page = 1; ; page++) {
        const response = await api('/' + resource + query({ page, limit: 100 }));
        out.push(...(response.data as Row[]).map(row => ({ value: String(row.id), label: String(row.full_name ?? row.name) })));
        if (page * 100 >= response.meta.total || !response.data.length) break;
      }
      if (mounted) setOptions(current => ({ ...current, [resource]: out }));
    }
    for (const key of Object.keys(emptyOptions) as (keyof Options)[]) void read(key).catch(() => undefined);
    return () => { mounted = false; };
  }, [optionsRevision]);
  const cfg = views[selected];
  return <>
    <div className="heading"><h1>{cfg?.title ?? links.find(([id]) => id === selected)?.[1]}</h1></div>
    {cfg && <ListView key={selected} selected={selected} options={options} admin={admin} superAdmin={user.role === 'SUPER_ADMIN'} onMasterChange={refreshOptions} />}
    {selected === 'import' && <BulkImport done={refreshOptions} />}
    {selected === 'reports' && <ReportsView options={options} />}
    {selected === 'settings' && <SettingsView />}
  </>;
}

function ListView({ selected, options, admin, superAdmin, onMasterChange }: { selected: string; options: Options; admin: boolean; superAdmin: boolean; onMasterChange: () => void }) {
  const cfg = views[selected];
  const [filters, setFilters] = useState<Record<string, string>>(() => { const initial: Record<string, string> = {}; if (selected === 'devices') initial.status = 'PENDING'; return initial; });
  const [rows, setRows] = useState<Row[]>([]);
  const [meta, setMeta] = useState<Row>({});
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState('');
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState<Selection>();
  const filtered = useMemo(() => query({ ...filters, sort }), [filters, sort]);
  const refresh = () => setRevision(value => value + 1);
  useEffect(() => {
    let live = true;
    async function load() {
      try {
        const response = await api(cfg.path + query({ ...filters, sort, page, limit: pageSize }));
        if (live) { setRows(response.data); setMeta(response.meta); setCounts(response.counts ?? {}); setError(''); }
      } catch (err) { if (live) setError((err as Error).message); }
      finally { if (live) setLoading(false); }
    }
    const timeout = setTimeout(load, 180);
    const timer = selected === 'today' ? setInterval(load, 60_000) : undefined;
    return () => { live = false; clearTimeout(timeout); clearInterval(timer); };
  }, [cfg.path, filters, page, revision, selected, sort]);
  const update = (key: string, value: string) => {
    setFilters(previous => ({ ...previous, [key]: value }));
    setPage(1);
  };
  async function open(type: Selection['type'], row: Row, action?: string) {
    try {
      const result = type === 'person' || type === 'site' ? (await api(cfg.path + '/' + row.id)).data : row;
      setDialog({ type, row: result, action });
    } catch (err) { setError((err as Error).message); }
  }
  const creation: Record<string, Selection['type']> = { users: 'person', sites: 'site', shifts: 'shift', holidays: 'holiday', departments: 'department' };
  const done = () => { setDialog(undefined); refresh(); if (creation[selected]) onMasterChange(); };
  const personWritable = admin && (superAdmin || !['ADMIN', 'SUPER_ADMIN'].includes(String(dialog?.row.role)));
  const actions = (row: Row) => {
    if (selected === 'today' || selected === 'attendance' || selected === 'punches') {
      const id = selected === 'attendance' ? row.id : row.attendance_day_id;
      return id ? <button className="text-btn link" onClick={() => setDialog({ type: 'day', row: { id }, action: admin ? 'Review' : undefined })}>View day</button> : null;
    }
    if (selected === 'users') return <><button className="text-btn link" onClick={() => open('person', row)}>View</button>
      {admin && (superAdmin || !['ADMIN', 'SUPER_ADMIN'].includes(String(row.role))) && <button className="text-btn" onClick={() => setDialog({ type: 'details', row, action: row.status === 'ACTIVE' ? 'deactivate' : 'activate' })}>{row.status === 'ACTIVE' ? 'Deactivate' : 'Activate'}</button>}</>;
    if (selected === 'devices') return <>{(row.status === 'PENDING' ? ['approve', 'reject'] : row.status === 'APPROVED' ? ['revoke'] : ['approve']).map(action =>
      <button key={action} className="text-btn link" onClick={() => open('device', row, action)}>{label(action)}</button>)}</>;
    if (creation[selected] && admin) return <><button className="text-btn link" onClick={() => open(creation[selected], row)}>Edit</button>
      {selected === 'holidays' && <button className="text-btn" onClick={() => setDialog({ type: 'details', row, action: 'delete' })}>Delete</button>}</>;
    return <button className="text-btn link" onClick={() => open('details', row)}>Details</button>;
  };
  const summary = meta.summary as Record<string, number> | undefined;
  return <>
    {selected === 'today' && <div className="metric-grid">{metrics.map(([key, title, state]) => <button className={filters.state === state && state ? 'metric chosen' : 'metric'} key={key} onClick={() => {
      if (key === 'blocked_attempts') location.hash = 'blocked'; else update('state', filters.state === state ? '' : state ?? '');
    }}><span>{title}</span><strong>{counts[key] ?? '—'}</strong></button>)}</div>}
    {summary && <div className="chips">{Object.entries(summary).map(([reason, total]) => <button className="secondary" key={reason} onClick={() => update('reason', filters.reason === reason ? '' : reason)}>{label(reason)} · {total}</button>)}</div>}
    <section className="panel">
      <div className="toolbar"><FilterBar filters={cfg.filters} fields={filters} options={options} onChange={update} />
        <div className="actions">
          {creation[selected] && admin && <button onClick={() => setDialog({ type: creation[selected], row: {} })}>Add {creation[selected]}</button>}
          <button className="secondary" onClick={async () => {
            try { await download(await raw(cfg.path + '/export' + filtered), selected + '.xlsx'); } catch (err) { setError((err as Error).message); }
          }}>Export XLSX</button>
        </div></div>
      <Notice>{error}</Notice>
      {loading ? <Empty text="Loading records…" /> : <DataTable rows={rows} columns={cfg.columns} sort={sort} onSort={value => { setSort(value); setPage(1); }} actions={actions}
        onFile={key => setDialog({ type: 'photo', row: { key } })} />}
      <Pager page={page} total={Number(meta.total ?? 0)} change={setPage} />
    </section>
    {dialog && <Dialog title={dialog.action ? label(dialog.action) : dialog.type === 'day' ? 'Attendance detail' : label(dialog.type)} close={() => setDialog(undefined)}>
      {dialog.type === 'person' && <PersonEditor row={dialog.row} options={options} editable={personWritable} superAdmin={superAdmin} done={done} />}
      {dialog.type === 'site' && <SiteEditor row={dialog.row} done={done} />}
      {dialog.type === 'shift' && <RecordEditor view="shifts" row={dialog.row} options={options} done={done} />}
      {dialog.type === 'holiday' && <RecordEditor view="holidays" row={dialog.row} options={options} done={done} />}
      {dialog.type === 'department' && <RecordEditor view="departments" row={dialog.row} options={options} done={done} />}
      {dialog.type === 'day' && <DayDetail id={String(dialog.row.id)} editable={admin} />}
      {dialog.type === 'photo' && <SignedPhoto objectKey={String(dialog.row.key)} alt="Attendance photo" />}
      {dialog.type === 'details' && !dialog.action && <pre>{JSON.stringify(dialog.row, null, 2)}</pre>}
      {dialog.type === 'details' && dialog.action && <Form action={label(dialog.action)} submit={async () => {
        const deleting = dialog.action === 'delete';
        await api(cfg.path + '/' + dialog.row.id + (deleting ? '' : '/' + dialog.action), deleting ? 'DELETE' : 'POST');
        done();
      }}><p>{label(dialog.action)} {String(dialog.row.name ?? dialog.row.full_name ?? 'this record')}?</p></Form>}
      {dialog.type === 'device' && <Form action={label(dialog.action!)} submit={async fields => {
        await api('/devices/' + dialog.row.id + '/' + dialog.action, 'POST', { remark: String(fields.get('remark')).trim() });
        done();
      }}><p>{display(dialog.row.model)} · {display(at(dialog.row, 'user.full_name'))}</p>
        <Field title="Remark"><textarea name="remark" required minLength={3} maxLength={255} /></Field></Form>}
    </Dialog>}
  </>;
}

function Pager({ page, total, change }: { page: number; total: number; change: (page: number) => void }) {
  const last = Math.max(1, Math.ceil(total / pageSize));
  return <div className="pager"><span>{total} records · Page {page} of {last}</span><div className="actions">
    <button className="secondary" disabled={page <= 1} onClick={() => change(page - 1)}>Previous</button>
    <button className="secondary" disabled={page >= last} onClick={() => change(page + 1)}>Next</button>
  </div></div>;
}

function reportInitial(kind: string): Record<string, string> {
  const date = dateNow();
  return defaults[kind] === 'month' ? { month: date.slice(0, 7) } : defaults[kind] === 'range' ? { from: date.slice(0, 7) + '-01', to: date } : { date };
}

function ReportsView({ options }: { options: Options }) {
  const [kind, setKind] = useState('daily');
  const [fields, setFields] = useState<Record<string, string>>(() => reportInitial('daily'));
  const [rows, setRows] = useState<Row[]>([]);
  const [columns, setColumns] = useState<Column[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [sort, setSort] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      api('/reports/' + kind + query({ ...fields, sort, page, limit: pageSize })).then(response => {
        if (!live) return;
        setRows(response.data.rows);
        setColumns(response.data.columns.map((column: { key: string; header: string }) => [column.key, column.header, column.key]));
        setTotal(response.meta.total);
        setError('');
      }, err => { if (live) setError(err.message); });
    }, 180);
    return () => { live = false; clearTimeout(timer); };
  }, [kind, fields, page, sort]);
  async function exportReport(format: 'XLSX' | 'PDF') {
    setError(''); setMessage('Preparing report…'); setExporting(true);
    try {
      const filters = Object.fromEntries(Object.entries(fields).filter(([, value]) => value).map(([key, value]) => [key, key === 'reason' ? value.split(',') : value]));
      const response = await raw('/reports/export', 'POST', { report_type: kind.replaceAll('-', '_'), format, filters: { ...filters, ...(sort && { sort }) } });
      if (response.status !== 202) await download(response, kind + '.' + format.toLowerCase());
      else {
        const queued = (await response.json()).data.id;
        const until = Date.now() + 120_000;
        let ready = false;
        while (!ready && Date.now() < until) {
          const status = (await api('/reports/exports/' + queued)).data;
          if (status.status === 'FAILED') throw new Error(status.error || 'Export failed.');
          if (status.download_url) { window.location.assign(status.download_url); ready = true; }
          else await new Promise(resolve => setTimeout(resolve, 1200));
        }
        if (!ready) throw new Error('The report is still being generated.');
      }
      setMessage('Report download started.');
    } catch (err) { setError((err as Error).message); setMessage(''); } finally { setExporting(false); }
  }
  return <section className="panel"><div className="toolbar">
    <Field title="Report"><select value={kind} onChange={event => { setKind(event.target.value); setFields(reportInitial(event.target.value)); setPage(1); setSort(''); }}>
      {Object.entries(reports).map(([value, report]) => <option key={value} value={value}>{report.title}</option>)}</select></Field>
    <FilterBar filters={reports[kind].filters} fields={fields} options={options} onChange={(key, value) => { setFields(current => ({ ...current, [key]: value })); setPage(1); }} />
    <div className="actions"><button disabled={exporting} onClick={() => exportReport('XLSX')}>Export XLSX</button><button className="secondary" disabled={exporting} onClick={() => exportReport('PDF')}>Export PDF</button></div>
    </div><Notice>{error}</Notice>{message && <p role="status">{message}</p>}
    <DataTable rows={rows} columns={columns} sort={sort} onSort={value => { setSort(value); setPage(1); }} /><Pager page={page} total={total} change={setPage} />
  </section>;
}

function SettingsView() {
  const [settings, setSettings] = useState<Row[]>([]);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  useEffect(() => { api('/settings').then(result => setSettings(result.data), err => setError(err.message)); }, []);
  async function save(data: FormData) {
    const values = Object.fromEntries(settings.map(setting => {
      const key = String(setting.key), input = data.get(key);
      return [key, typeof setting.value === 'boolean' ? input === 'true' : typeof setting.value === 'number' ? Number(input) : String(input ?? '')];
    }).filter(([key, value]) => value !== settings.find(setting => setting.key === key)?.value));
    if (!Object.keys(values).length) return;
    const result = await api('/settings', 'PATCH', values);
    setSettings(result.data);
    setStatus('Settings saved.');
  }
  return <section className="panel"><Notice>{error}</Notice>{status && <p role="status">{status}</p>}
    {settings.length > 0 && <Form submit={save}><div className="settings-grid">{settings.map(setting => <label className="field" key={String(setting.key)}>
      <span>{label(String(setting.key))}</span><small>{String(setting.description)}</small>
      {typeof setting.value === 'boolean' ? <select name={String(setting.key)} defaultValue={String(setting.value)}><option value="true">Yes</option><option value="false">No</option></select>
        : <input name={String(setting.key)} type={typeof setting.value === 'number' ? 'number' : 'text'} step="any" defaultValue={String(setting.value)} />}
    </label>)}</div></Form>}
  </section>;
}
