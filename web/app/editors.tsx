'use client';
import dynamic from 'next/dynamic';
import { useEffect, useState } from 'react';
import { api, download, query, raw } from '../lib/api';
import { DataTable, Field, Form, Notice, SignedPhoto } from './components';
import { at, dateNow, display, label, roles, statuses, type Options, type Row } from './views';
import type { Fence, Point } from './map';
const Map = dynamic(() => import('./map'), { ssr: false, loading: () => <p className="empty">Loading map…</p> });
const text = (data: FormData, key: string) => String(data.get(key) ?? '').trim();
const strings = (data: FormData, keys: string[]) => Object.fromEntries(keys.map(key => [key, text(data, key) || undefined]));
const numbers = (data: FormData, keys: string[]) => Object.fromEntries(keys.map(key => [key, text(data, key) === '' ? undefined : Number(text(data, key))]));
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const identityColumns: [string, string][] = [['date', 'Date'], ['status', 'Status'], ['check_in_at', 'In'], ['check_out_at', 'Out']];
function Select({ name, values, initial = '', multiple = false, empty = true }: { name: string; values: { value: string; label: string }[]; initial?: string | string[]; multiple?: boolean; empty?: boolean }) {
  return <select name={name} defaultValue={initial} multiple={multiple} size={multiple ? 4 : undefined}>{!multiple && empty && <option value="">None</option>}
    {values.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>;
}
function Text({ row, name, title, type = 'text', required = false, initial }: { row?: Row; name: string; title: string; type?: string; required?: boolean; initial?: string }) {
  const value = row?.[name];
  return <Field title={title}><input name={name} type={type} required={required} defaultValue={value === undefined || value === null ? initial : String(value)} /></Field>;
}
function Toggle({ row, name, title, initial = false }: { row: Row; name: string; title: string; initial?: boolean }) {
  return <label className="toggle"><input name={name} type="checkbox" defaultChecked={row[name] === undefined ? initial : Boolean(row[name])} />{title}</label>;
}
export function PersonEditor({ row, options, superAdmin, editable, done }: { row: Row; options: Options; superAdmin: boolean; editable: boolean; done: () => void }) {
  const id = row.id as string | undefined;
  async function save(data: FormData) {
    const selected = data.getAll('site_ids').map(String);
    const primary = text(data, 'primary_site_id');
    if (primary && !selected.includes(primary)) throw new Error('Choose a primary site from the selected sites.');
    const body = {
      ...strings(data, ['employee_code', 'full_name', 'phone', 'designation', 'password', 'role']),
      email: text(data, 'email') || null, date_of_joining: text(data, 'date_of_joining') || null,
      department_id: text(data, 'department_id') || null, manager_id: text(data, 'manager_id') || null,
      is_attendance_tracked: data.has('is_attendance_tracked'), mfa_enabled: data.has('mfa_enabled'),
    };
    const shift = text(data, 'shift_id'), effective = text(data, 'effective_from');
    const weekOff = data.has('override_week_off') ? data.getAll('week_off').map(Number) : null;
    if (shift && id && shift !== at(row, 'shift.id') && !effective) throw new Error('Enter an effective date for the new shift.');
    const currentSites = (row.sites as Row[] | undefined) ?? [];
    const sitesChanged = currentSites.length !== selected.length || selected.some(site => !currentSites.some(existing => existing.id === site))
      || (primary || selected[0] || '') !== (currentSites.find(site => site.is_primary)?.id ?? '');
    const result = await api(id ? '/users/' + id : '/users', id ? 'PATCH' : 'POST', {
      ...body, ...(!id && { site_ids: selected, primary_site_id: primary || selected[0], shift_id: shift || undefined,
        shift_effective_from: effective || undefined, week_off_override: weekOff ?? undefined }),
    });
    const userId = id ?? result.data.id;
    if (id && sitesChanged) await api('/users/' + userId + '/sites', 'PUT', { site_ids: selected, primary_site_id: primary || selected[0] });
    if (id && shift && effective) await api('/users/' + userId + '/shifts', 'POST', { shift_id: shift, effective_from: effective, week_off_override: weekOff });
    const image = data.get('photo');
    if (image instanceof File && image.size) {
      const form = new FormData(); form.set('photo', image);
      await api('/users/' + userId + '/photo', 'POST', form);
    }
    done();
  }
  const members = ((row.sites ?? []) as Row[]);
  const override = at(row, 'shift.week_off_override');
  const allowed = superAdmin ? roles : ['EMPLOYEE', 'MANAGER'];
  return <>
    {row.profile_photo_key ? <div className="headshot"><SignedPhoto objectKey={String(row.profile_photo_key)} alt={String(row.full_name)} /></div> : null}
    {editable ? <Form submit={save}>
      <div className="form-grid">
        <Text row={row} name="employee_code" title="Employee code" required /><Text row={row} name="full_name" title="Full name" required />
        <Text row={row} name="phone" title="Mobile number" type="tel" required /><Text row={row} name="email" title="Email" type="email" />
        <Text row={row} name="designation" title="Designation" /><Text row={row} name="date_of_joining" title="Joining date" type="date" />
        <Field title="Role"><Select name="role" initial={String(row.role ?? 'EMPLOYEE')} empty={false} values={allowed.map(value => ({ value, label: label(value) }))} /></Field>
        <Text name="password" title="Web password" type="password" />
        <Field title="Department"><Select name="department_id" initial={String(at(row, 'department.id') ?? '')} values={options.departments} /></Field>
        <Field title="Manager"><Select name="manager_id" initial={String(at(row, 'manager.id') ?? '')} values={options.users.filter(option => option.value !== id)} /></Field>
        <Field title="Assigned sites"><Select name="site_ids" values={options.sites} initial={members.map(member => String(member.id))} multiple /></Field>
        <Field title="Primary site"><Select name="primary_site_id" values={options.sites} initial={String(members.find(member => member.is_primary)?.id ?? '')} /></Field>
        <Field title="Shift"><Select name="shift_id" values={options.shifts} initial={String(at(row, 'shift.id') ?? '')} /></Field>
        <Text name="effective_from" title="New shift effective date" type="date" />
        <Field title="Profile photo"><input type="file" name="photo" accept="image/jpeg,image/png" /></Field>
      </div>
      <div className="toggles"><Toggle row={row} name="is_attendance_tracked" title="Track attendance" initial /><Toggle row={row} name="mfa_enabled" title="Require SMS verification on web login" />
        <Toggle row={{ override_week_off: Array.isArray(override) }} name="override_week_off" title="Override shift week-off" /></div>
      <div className="toggles">{weekdays.map((day, index) => <label className="toggle" key={day}><input type="checkbox" name="week_off" value={index} defaultChecked={Array.isArray(override) && override.includes(index)} />{day}</label>)}</div>
    </Form> : <dl className="facts">{['employee_code', 'full_name', 'email', 'phone', 'designation', 'status', 'sites'].map(key => <div key={key}><dt>{label(key)}</dt><dd>{display(row[key])}</dd></div>)}</dl>}
    {id && <>
      <h3>Shift history</h3><DataTable rows={(row.shift_history ?? []) as Row[]} columns={[[ 'shift_name', 'Shift'], ['effective_from', 'From'], ['effective_to', 'To'], ['week_off_override', 'Week-off override']]} />
      <h3>Device history</h3><DataTable rows={(row.device_history ?? []) as Row[]} columns={[[ 'model', 'Model'], ['platform', 'Platform'], ['status', 'Status'], ['last_seen_at', 'Last seen']]} />
      <h3>Last 30 days</h3><DataTable rows={((row.recent_attendance ?? []) as Row[]).map(item => ({ ...item, date: item.attendance_date }))} columns={identityColumns} />
    </>}
  </>;
}

export function SiteEditor({ row, done }: { row: Row; done: () => void }) {
  const [kind, setKind] = useState(String(row.geofence_type ?? 'CIRCLE'));
  const [center, setCenter] = useState<Point | null>((row.center as Point | undefined) ?? null);
  const [polygon, setPolygon] = useState<Point[]>((row.polygon as Point[] | undefined) ?? []);
  const [radius, setRadius] = useState(Number(row.radius_m ?? 100));
  const [testing, setTesting] = useState(false);
  const [testPoint, setTestPoint] = useState<Point>();
  const [result, setResult] = useState('');
  const [address, setAddress] = useState(String(row.address ?? ''));
  const [focus, setFocus] = useState<Point>();
  const [matches, setMatches] = useState<{ lat: string; lon: string; display_name: string }[]>([]);
  const [searchPending, setSearchPending] = useState(false);
  const [searchedAt, setSearchedAt] = useState(0);
  async function geocode() {
    if (!address.trim() || searchPending || Date.now() - searchedAt < 1500) return;
    setSearchPending(true); setSearchedAt(Date.now()); setResult('');
    try {
      const response = await fetch('https://nominatim.openstreetmap.org/search' + query({ q: address, format: 'jsonv2', limit: 5 }), { referrerPolicy: 'origin' });
      if (!response.ok) throw new Error('Address search is temporarily unavailable.');
      const choices = await response.json();
      setMatches(choices);
      if (!choices.length) setResult('No matching addresses.');
    } catch (error) { setResult((error as Error).message); }
    finally { setSearchPending(false); }
  }
  async function choose(point: Point) {
    if (!testing) { setCenter(point); return; }
    setTestPoint(point);
    try {
      const response = await api('/sites/' + row.id + '/test-point' + query({ lat: point.lat, lng: point.lng }));
      setResult(response.data.inside ? 'Test point is inside the saved fence.' : 'Test point is outside the saved fence.');
    } catch (err) { setResult((err as Error).message); }
  }
  async function save(data: FormData) {
    if (kind === 'CIRCLE' && !center) throw new Error('Select the circle centre on the map.');
    if (kind === 'POLYGON' && (polygon.length < 3 || polygon.length > 50)) throw new Error('Draw a polygon with 3–50 points.');
    if (Boolean(text(data, 'allowed_from')) !== Boolean(text(data, 'allowed_to'))) throw new Error('Enter both times for the site punch window.');
    await api(row.id ? '/sites/' + row.id : '/sites', row.id ? 'PATCH' : 'POST', {
      ...strings(data, ['code', 'name', 'timezone', 'status']), address: address || null, geofence_type: kind,
      max_accuracy_m: text(data, 'max_accuracy_m') === '' ? null : Number(text(data, 'max_accuracy_m')),
      allowed_from: text(data, 'allowed_from') || null, allowed_to: text(data, 'allowed_to') || null,
      ...(kind === 'CIRCLE' ? { center, radius_m: radius } : { polygon }),
    });
    done();
  }
  return <Form submit={save}>
    <div className="form-grid">
      <Text row={row} name="code" title="Site code" required /><Text row={row} name="name" title="Site name" required />
      <Field title="Address"><input value={address} onChange={event => setAddress(event.target.value)} /></Field>
      <div className="field"><span>Map lookup</span><button type="button" className="secondary" onClick={geocode} disabled={searchPending}>{searchPending ? 'Searching…' : 'Find address'}</button></div>
      <Text row={row} name="timezone" title="Time zone" initial="Asia/Kolkata" required />
      <Field title="Status"><Select name="status" empty={false} initial={String(row.status ?? 'ACTIVE')} values={[{ value: 'ACTIVE', label: 'Active' }, { value: 'INACTIVE', label: 'Inactive' }]} /></Field>
      <Field title="Geofence type"><select value={kind} onChange={event => { setKind(event.target.value); setTesting(false); }}><option value="CIRCLE">Circle</option><option value="POLYGON">Polygon</option></select></Field>
      <Text row={row} name="max_accuracy_m" title="Accuracy limit (m)" type="number" />
      <Text row={row} name="allowed_from" title="Open from" type="time" /><Text row={row} name="allowed_to" title="Open until" type="time" />
    </div>
    {matches.length > 0 && <ul className="choices">{matches.map(match => <li key={match.display_name}><button type="button" className="text-btn link" onClick={() => {
      const point = { lat: Number(match.lat), lng: Number(match.lon) };
      setAddress(match.display_name); setFocus(point); if (kind === 'CIRCLE') setCenter(point); setMatches([]);
    }}>{match.display_name}</button></li>)}</ul>}
    {kind === 'CIRCLE' ? <Field title={'Radius · ' + radius + ' m'}><input type="range" min="20" max="2000" step="1" value={radius} onChange={event => setRadius(Number(event.target.value))} /></Field> : null}
    <div className="actions"><span>{testing ? 'Click to test against the saved fence.' : kind === 'CIRCLE' ? 'Click the map to set the centre.' : 'Use the polygon tool to draw the boundary.'}</span>
      {row.id ? <button type="button" className="secondary" onClick={() => { setTesting(!testing); setResult(''); }}>{testing ? 'Finish testing' : 'Test point'}</button> : null}</div>
    <Map mode={testing ? 'test' : kind === 'CIRCLE' ? 'center' : 'polygon'} fences={[{ geofence_type: kind, center, radius_m: radius, polygon }]} points={testPoint ? [testPoint] : []} focus={focus} onPick={choose} onDraw={setPolygon} />
    <Notice>{result}</Notice>
  </Form>;
}

export function RecordEditor({ view, row, options, done }: { view: 'shifts' | 'holidays' | 'departments'; row: Row; options: Options; done: () => void }) {
  async function save(data: FormData) {
    let body: Row;
    const active = data.has('is_active');
    if (view === 'shifts') body = {
      ...strings(data, ['name', 'start_time', 'end_time']), ...numbers(data, ['grace_min', 'half_day_min', 'full_day_min', 'early_checkin_min']),
      week_off_days: data.getAll('week_off_days').map(Number), ...(row.id ? { is_active: active } : {}),
    };
    else if (view === 'holidays') body = { ...strings(data, ['name', 'holiday_date']), site_id: text(data, 'site_id') || null, is_optional: data.has('is_optional') };
    else body = { ...strings(data, ['name', 'code']), ...(row.id ? { is_active: active } : {}) };
    await api('/' + view + (row.id ? '/' + row.id : ''), row.id ? 'PATCH' : 'POST', body);
    done();
  }
  const off = (row.week_off_days ?? [0]) as number[];
  return <Form submit={save}><div className="form-grid">
    <Text row={row} name="name" title="Name" required />
    {view === 'shifts' && <>
      <Text row={row} name="start_time" title="Start" type="time" required /><Text row={row} name="end_time" title="End" type="time" required />
      <Text row={row} name="grace_min" title="Grace minutes" type="number" initial="10" /><Text row={row} name="half_day_min" title="Half day minutes" type="number" initial="240" />
      <Text row={row} name="full_day_min" title="Full day minutes" type="number" initial="480" /><Text row={row} name="early_checkin_min" title="Early check-in minutes" type="number" />
    </>}
    {view === 'holidays' && <>
      <Text row={row} name="holiday_date" title="Date" type="date" initial={dateNow()} required />
      <Field title="Site (blank applies to all sites)"><Select name="site_id" values={options.sites} initial={String(row.site_id ?? '')} /></Field>
      <Toggle row={row} name="is_optional" title="Optional holiday" />
    </>}
    {view === 'departments' && <Text row={row} name="code" title="Code" required />}
    {((view === 'departments' || view === 'shifts') && !!row.id) && <Toggle row={row} name="is_active" title="Active" initial />}
  </div>
  {view === 'shifts' && <div className="toggles">{weekdays.map((day, index) => <label className="toggle" key={day}><input type="checkbox" name="week_off_days" value={index} defaultChecked={off.includes(index)} />{day}</label>)}</div>}
  </Form>;
}

export function BulkImport({ done }: { done: () => void }) {
  const [file, setFile] = useState<File>();
  const [preview, setPreview] = useState<{ total_rows: number; preview?: Row[]; results: Row[]; created: number; updated: number; errors: Row[] }>();
  const [committed, setCommitted] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function process(validate: boolean) {
    if (!file) return;
    setBusy(true); setError('');
    const body = new FormData(); body.set('file', file);
    try {
      setPreview((await api('/users/import' + (validate ? '/validate' : ''), 'POST', body)).data);
      setCommitted(!validate);
      if (!validate) done();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  return <section className="panel"><div className="toolbar">
    <button className="secondary" onClick={async () => {
      try { await download(await raw('/users/import/template'), 'users-import-template.csv'); } catch (err) { setError((err as Error).message); }
    }}>Download CSV template</button>
    <input aria-label="CSV file" type="file" accept=".csv,text/csv" onChange={event => { setFile(event.target.files?.[0]); setPreview(undefined); setCommitted(false); }} />
    <button disabled={!file || busy} onClick={() => process(true)}>Validate and preview</button>
    {preview && !committed && <button disabled={busy} onClick={() => process(false)}>Import valid rows</button>}
  </div>
  <Notice>{error}</Notice>
  {preview && <>
    <p role="status">{preview.created} {committed ? 'created' : 'to create'} · {preview.updated} {committed ? 'updated' : 'to update'} · {preview.errors.length} errors</p>
    {preview.preview?.length ? <><h3>First {preview.preview.length} rows</h3><DataTable rows={preview.preview} columns={Object.keys(preview.preview[0]).map(key => [key, label(key)])} /></> : null}
    <h3>Row results</h3><DataTable rows={preview.results} columns={[[ 'row', 'Row'], ['employee_code', 'Employee code'], ['result', 'Result'], ['message', 'Error']]}/>
  </>}</section>;
}

function localInput(value: unknown): string {
  if (typeof value !== 'string') return '';
  const date = new Date(new Date(value).getTime() + 330 * 60_000);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 16);
}
export function DayDetail({ id, editable }: { id: string; editable: boolean }) {
  const [row, setRow] = useState<Row>();
  const [logs, setLogs] = useState<Row[]>([]);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let live = true;
    api('/attendance/' + id).then(response => { if (live) setRow(response.data); }, err => { if (live) setError(err.message); });
    if (editable) api('/audit-logs' + query({ entity_type: 'attendance_day', entity_id: id })).then(response => { if (live) setLogs(response.data); }, err => { if (live) setError(err.message); });
    return () => { live = false; };
  }, [id, editable, refresh]);
  if (!row) return <Notice>{error || 'Loading attendance…'}</Notice>;
  const punches = (row.punches ?? []) as Row[];
  return <div className="detail">
    <p>{display(at(row, 'user.full_name'))} · {display(row.date)} · {display(row.status)}</p>
    <Notice>{error}</Notice>
    <Map fences={at(row, 'map.sites') as Fence[]} points={at(row, 'map.points') as Point[]} />
    <div className="punch-grid">{punches.map(punch => <section key={String(punch.id)} className="panel">
      <h3>{display(punch.punch_type)}</h3>
      <div className="photo-pair">{punch.selfie_url ? <figure><img src={String(punch.selfie_url)} alt="Punch selfie" /><figcaption>Selfie</figcaption></figure> : null}
      {row.profile_photo_url ? <figure><img src={String(row.profile_photo_url)} alt="Employee profile" /><figcaption>Profile photo</figcaption></figure> : null}</div>
      <dl className="facts">{['server_time', 'device_time', 'time_mismatch', 'accuracy_m', 'distance_from_site_m', 'review_status', 'site.name', 'device.model'].map(key => <div key={key}><dt>{label(key.split('.').at(-1)!)}</dt><dd>{display(at(punch, key))}</dd></div>)}</dl>
      {editable && <Form action="Save review" submit={async data => {
        await api('/punches/' + punch.id + '/review', 'PATCH', { review_status: text(data, 'review_status'), remark: text(data, 'remark') || undefined });
        setRefresh(value => value + 1);
      }}><Field title="Review"><select name="review_status"><option value="VERIFIED">Verified</option><option value="SUSPICIOUS">Suspicious</option></select></Field>
        <Text name="remark" title="Remark" /></Form>}
    </section>)}</div>
    {editable && <>
      <h3>Correct attendance</h3>
      <Form submit={async data => {
        const date = (key: string) => text(data, key) ? new Date(text(data, key) + ':00+05:30').toISOString() : undefined;
        await api('/attendance/' + id, 'PATCH', { check_in_at: date('check_in_at'), check_out_at: date('check_out_at'), status: text(data, 'status') || undefined, reason: text(data, 'reason') });
        setRefresh(value => value + 1);
      }}><div className="form-grid">
        <Text name="check_in_at" title="Check-in (IST)" type="datetime-local" initial={localInput(row.check_in_at)} />
        <Text name="check_out_at" title="Check-out (IST)" type="datetime-local" initial={localInput(row.check_out_at)} />
        <Field title="Status"><Select name="status" values={statuses.map(value => ({ value, label: label(value) }))} /></Field>
        <Text name="reason" title="Reason" required />
      </div></Form>
      <h3>Change history</h3>
      {logs.map(log => <details key={String(log.id)}><summary>{display(log.created_at)} · {display(at(log, 'actor.full_name'))} · {display(log.reason)}</summary><pre>{JSON.stringify({ before: log.before, after: log.after }, null, 2)}</pre></details>)}
    </>}
  </div>;
}
