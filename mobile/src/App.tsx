import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Image, Linking, Platform, Pressable, ScrollView, StatusBar, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { File } from 'expo-file-system';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import * as LocalAuthentication from 'expo-local-authentication';
import * as SecureStore from 'expo-secure-store';
import * as ImageManipulator from 'expo-image-manipulator';
import * as Crypto from 'expo-crypto';
import Constants from 'expo-constants';
import { api, ApiError, getDevice, logout, onSessionLost, restoreSession, saveSession, version } from './api';
import { freshFix, integrity, LocationError, permission, siteStatus, type LocationBlock } from './location';
import { Button, Card, colors, duration, Input, Notice, statusColors, styles, time, Value, words } from './ui';
import type { AppConfig, Day, Month, Person, PunchResult, Session, Today } from './types';

type Tab = 'Home' | 'History' | 'Profile';
type PunchType = 'CHECK_IN' | 'CHECK_OUT';
const removePhoto = (uri: string) => { try { if (uri) new File(uri).delete(); } catch { /* Temporary camera cache. */ } };
const message = (err: unknown) => err instanceof Error ? err.message : 'Something went wrong. Try again.';
const biometricsKey = 'attendance.biometric.v1';
const tabs: Tab[] = ['Home', 'History', 'Profile'];
const compare = (a: string, b: string) => {
  const left = a.split('.').map(Number), right = b.split('.').map(Number);
  return left.map((value, index) => value - (right[index] ?? 0)).find(n => n !== 0) ?? 0;
};
async function openSettings(kind: 'location' | 'app') {
  if (Platform.OS === 'android' && kind === 'location') {
    try { await Linking.sendIntent('android.settings.LOCATION_SOURCE_SETTINGS'); return; } catch {}
  }
  await Linking.openSettings();
}

export default function App() {
  const [config, setConfig] = useState<AppConfig>();
  const [person, setPerson] = useState<Person>();
  const [loading, setLoading] = useState(true);
  const [blocked, setBlocked] = useState('');
  const [error, setError] = useState('');
  const [tab, setTab] = useState<Tab>('Home');
  const [biometric, setBiometric] = useState(false);
  const [locked, setLocked] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const unlocked = useRef(false);

  const loadPerson = useCallback(async () => setPerson(await api<Person>('/auth/me')), []);
  const start = useCallback(async () => {
    setLoading(true); setError(''); setBlocked('');
    try {
      const device = integrity();
      if (device.is_rooted || device.is_emulator) { setBlocked('This device failed the attendance integrity check.'); return; }
      await getDevice();
      const mobile = await api<AppConfig>('/auth/mobile-config', 'GET', undefined, false);
      setConfig(mobile);
      if (compare(version, mobile.min_app_version) < 0) return;
      const useBio = await SecureStore.getItemAsync(biometricsKey) === 'yes';
      setBiometric(useBio);
      if (useBio && !unlocked.current) { setLocked(true); return; }
      if (await restoreSession()) await loadPerson();
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) setError(message(err));
    } finally { setLoading(false); }
  }, [loadPerson]);

  useEffect(() => {
    onSessionLost(() => { setPerson(undefined); setLocked(false); });
    void start();
  }, [start]);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'background' && biometric && person) { unlocked.current = false; setLocked(true); }
      if (state === 'active') setEpoch(value => value + 1);
    });
    return () => subscription.remove();
  }, [biometric, person]);
  useEffect(() => {
    if (person?.device_status !== 'APPROVED' || !person.privacy_consent?.accepted_at || locked) return;
    const projectId = Constants.easConfig?.projectId ?? Constants.expoConfig?.extra?.eas?.projectId;
    if (!projectId) return;
    void (async () => {
      if (Platform.OS === 'android') await Notifications.setNotificationChannelAsync('attendance', { name: 'Attendance reminders', importance: Notifications.AndroidImportance.DEFAULT });
      const existing = await Notifications.getPermissionsAsync();
      const granted = existing.granted || (existing.canAskAgain && (await Notifications.requestPermissionsAsync()).granted);
      if (granted) {
        const token = (await Notifications.getExpoPushTokenAsync({ projectId })).data;
        await api('/me/device/push-token', 'PATCH', { push_token: token });
      }
    })().catch(() => undefined);
  }, [person?.device_status, person?.privacy_consent?.accepted_at, locked]);

  async function signOut() {
    try { await logout(); } catch { /* Local credentials are cleared even if the server is unavailable. */ }
    await SecureStore.deleteItemAsync(biometricsKey);
    unlocked.current = false; setPerson(undefined); setLocked(false); setBiometric(false); setTab('Home');
  }
  async function unlock() {
    try {
      const result = await LocalAuthentication.authenticateAsync({ promptMessage: 'Unlock Attendance', cancelLabel: 'Cancel' });
      if (!result.success) return;
      unlocked.current = true; setLocked(false); await start();
    } catch (err) { setError(message(err)); }
  }

  const updateUrl = Platform.OS === 'ios' ? process.env.EXPO_PUBLIC_IOS_STORE_URL : process.env.EXPO_PUBLIC_ANDROID_STORE_URL;
  const forceUpdate = config && compare(version, config.min_app_version) < 0;
  let content;
  if (loading) content = <ScrollView contentContainerStyle={styles.scroll}><Text style={styles.brand}>Attendance</Text><ActivityIndicator color={colors.green} /><Text style={styles.small}>Checking this device…</Text></ScrollView>;
  else if (blocked) content = <Screen title="Device blocked"><Notice text={blocked} /><Button label="Check again" action={() => void start()} /></Screen>;
  else if (forceUpdate) content = <Screen title="Update required"><Text style={styles.body}>Install Attendance {config.min_app_version} or later to continue.</Text>
    {updateUrl && updateUrl.startsWith('https://') ? <Button label="Open app store" action={() => void Linking.openURL(updateUrl)} /> : null}
    <Button quiet label="Check again" action={() => void start()} /></Screen>;
  else if (locked) content = <Screen title="Attendance locked"><Notice text={error} /><Button label="Unlock session" action={() => void unlock()} /><Button quiet label="Sign out" action={() => void signOut()} /></Screen>;
  else if (error && !config) content = <Screen title="Connection unavailable"><Notice text={error} /><Button label="Try again" action={() => void start()} /></Screen>;
  else if (!person) content = <Login initialError={error} done={loadPerson} />;
  else if (!person.privacy_consent?.accepted_at) content = <Consent config={config} done={loadPerson} signOut={signOut} />;
  else if (person.device_status !== 'APPROVED') content = <Pending status={person.device_status} refresh={loadPerson} signOut={signOut} />;
  else content = <>
    {tab === 'Home' && <Home person={person} epoch={epoch} />}
    {tab === 'History' && <History />}
    {tab === 'Profile' && <Profile biometric={biometric} setBiometric={setBiometric} signOut={signOut} />}
    <View style={styles.tabs}>{tabs.map(name => <Pressable style={[styles.tab, tab === name && { backgroundColor: '#dcece3' }]} key={name} accessibilityRole="tab"
      accessibilityState={{ selected: tab === name }} onPress={() => setTab(name)}><Text style={styles.label}>{name}</Text></Pressable>)}</View>
  </>;
  return <SafeAreaProvider><SafeAreaView style={styles.root}><StatusBar barStyle="dark-content" backgroundColor={colors.bg} />{content}</SafeAreaView></SafeAreaProvider>;
}

function Screen({ title, children }: { title: string; children: React.ReactNode }) {
  return <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
    <Text style={styles.brand}>Attendance</Text><Text style={styles.title}>{title}</Text>{children}
  </ScrollView>;
}

function Login({ done, initialError }: { done: () => Promise<void>; initialError: string }) {
  const [phone, setPhone] = useState('');
  const [otp, setOtp] = useState('');
  const [step, setStep] = useState('phone');
  const [until, setUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError);
  const seconds = Math.max(0, Math.ceil((until - now) / 1000));
  useEffect(() => {
    if (!until) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [until]);
  async function send() {
    if (!/^\d{10}$/.test(phone)) { setError('Enter a 10-digit Indian mobile number.'); return; }
    setBusy(true); setError('');
    try {
      const data = await api<{ resend_after: number }>('/auth/otp/send', 'POST', { phone: '+91' + phone }, false);
      setUntil(Date.now() + data.resend_after * 1000); setNow(Date.now()); setStep('otp');
    } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }
  async function verify() {
    setBusy(true); setError('');
    try {
      const result = await api<Session>('/auth/otp/verify', 'POST', { phone: '+91' + phone, otp, device: { ...await getDevice(), ...integrity() } }, false);
      await saveSession(result); await done();
    } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }
  return <Screen title={step === 'phone' ? 'Sign in' : 'Verify your number'}>
    <Card>{step === 'phone' ? <>
      <Input label="Mobile number (+91)" keyboardType="phone-pad" textContentType="telephoneNumber" value={phone} maxLength={10} onChangeText={value => setPhone(value.replace(/\D/g, ''))} />
      <Button label={busy ? 'Sending…' : 'Send code'} action={() => void send()} disabled={busy} />
    </> : <>
      <Text style={styles.small}>Enter the six-digit code sent to +91 {phone}.</Text>
      <Input label="Verification code" keyboardType="number-pad" textContentType="oneTimeCode" autoComplete="sms-otp" maxLength={6} value={otp} onChangeText={value => setOtp(value.replace(/\D/g, ''))} />
      <Button label={busy ? 'Verifying…' : 'Verify code'} action={() => void verify()} disabled={busy || otp.length !== 6} />
      <Button quiet label={seconds ? 'Resend in ' + seconds + 's' : 'Resend code'} action={() => void send()} disabled={busy || seconds > 0} />
      <Button quiet label="Change mobile number" action={() => { setStep('phone'); setOtp(''); setError(''); }} />
    </>}<Notice text={error} /></Card>
  </Screen>;
}

function Consent({ config, done, signOut }: { config?: AppConfig; done: () => Promise<void>; signOut: () => Promise<void> }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return <Screen title="Attendance privacy"><Card>
    <Text style={styles.body}>Attendance uses your position to check the assigned work site and saves a camera selfie with each punch.</Text>
    {config?.privacy_policy_url ? <Button quiet label="Read the privacy policy" action={() => void Linking.openURL(config.privacy_policy_url!)} /> : <Notice text="Ask your administrator to publish the privacy policy before continuing." />}
    <Button label="Accept and continue" disabled={busy || !config?.privacy_policy_url} action={() => {
      setBusy(true); setError('');
      api('/auth/consent', 'POST').then(done).catch(err => setError(message(err))).finally(() => setBusy(false));
    }} /><Notice text={error} /><Button quiet label="Sign out" action={() => void signOut()} />
  </Card></Screen>;
}

function Pending({ status, refresh, signOut }: { status?: string; refresh: () => Promise<void>; signOut: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <Screen title={status === 'PENDING' ? 'Device awaiting approval' : 'Device access unavailable'}><Card>
    <Text style={styles.body}>Ask your administrator to approve this device. Current status: {words(status)}.</Text>
    <Button label={busy ? 'Checking…' : 'Refresh status'} disabled={busy} action={() => {
      setBusy(true); setError(''); refresh().catch(err => setError(message(err))).finally(() => setBusy(false));
    }} /><Notice text={error} /><Button quiet label="Sign out" action={() => void signOut()} />
  </Card></Screen>;
}

function Home({ person, epoch }: { person: Person; epoch: number }) {
  const [today, setToday] = useState<Today>();
  const [state, setState] = useState<'CHECKING' | 'READY' | LocationBlock>('CHECKING');
  const [area, setArea] = useState({ inside: false, message: 'Check your location at the work site.' });
  const [stage, setStage] = useState(false);
  const [last, setLast] = useState<PunchResult>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const wasLogged = useRef<LocationBlock | null>(null);
  const load = useCallback(async () => setToday(await api<Today>('/me/today')), []);
  useEffect(() => { void load().catch(err => setError(message(err))); }, [load, epoch]);
  const punchType: PunchType = today?.state === 'CHECKED_IN' ? 'CHECK_OUT' : 'CHECK_IN';

  const clientEvent = useCallback(async (code: LocationBlock) => {
    if (wasLogged.current === code) return;
    try { await api('/attendance/client-events', 'POST', { event: code, attempt_type: punchType, device_time: new Date().toISOString() }); wasLogged.current = code; }
    catch { /* The event can be retried when connectivity returns. */ }
  }, [punchType]);
  useEffect(() => {
    void permission().then(async result => {
      setState(result);
      if (result !== 'READY') { setArea({ inside: false, message: '' }); await clientEvent(result); }
      else wasLogged.current = null;
    }).catch(err => setError(message(err)));
  }, [epoch, clientEvent]);

  async function locate(next?: 'camera') {
    if (!today) return;
    setBusy(true); setError('');
    try {
      const check = siteStatus(await freshFix(), today);
      setState('READY'); setArea(check);
      if (next && check.inside) setStage(true);
    } catch (err) {
      setArea({ inside: false, message: '' });
      if (err instanceof LocationError) { setState(err.code); await clientEvent(err.code); }
      setError(message(err));
    } finally { setBusy(false); }
  }
  useEffect(() => {
    if (!today || state !== 'READY' || stage || today.state === 'CHECKED_OUT') return;
    let live = true;
    freshFix().then(fix => {
      if (live) setArea(siteStatus(fix, today));
    }, async err => {
      if (!live) return;
      if (err instanceof LocationError) { setState(err.code); await clientEvent(err.code); }
      setError(message(err));
    });
    return () => { live = false; };
  }, [today, state, epoch, clientEvent, stage]);
  const completed = today?.state === 'CHECKED_OUT';
  if (stage && today) return <Selfie today={today} punchType={punchType} report={clientEvent} cancel={() => setStage(false)} done={result => {
    setLast(result); setStage(false); void load().catch(err => setError(message(err)));
  }} />;

  return <Screen title={'Hello, ' + person.full_name.split(' ')[0]}>
    <Text style={styles.small}>{today?.date ?? 'Loading shift…'}</Text>
    <Card><Text style={styles.headline}>{today?.shift?.name ?? 'Your shift'}</Text><Text style={styles.body}>{today?.shift ? today.shift.start + ' – ' + today.shift.end + (today.shift.is_night_shift ? ' · Night shift' : '') : 'Shift information is unavailable.'}</Text>
      {today?.holiday && <Text style={styles.small}>{today.holiday.name}</Text>}
      <View style={styles.row}><Value label="In" text={time(today?.check_in_at)} /><Value label="Out" text={time(today?.check_out_at)} /><Value label="Worked" text={duration(today?.worked_minutes)} /></View>
    </Card>
    {state === 'LOCATION_OFF' && <Card><Text style={styles.headline}>Location is OFF</Text><Text style={styles.body}>Enable your phone’s location services to mark attendance.</Text>
      <Button label="Open location settings" action={() => void openSettings('location').catch(err => setError(message(err)))} /></Card>}
    {state === 'PERMISSION_DENIED' && <Card><Text style={styles.headline}>Allow location access</Text><Text style={styles.body}>We use location to confirm you are physically at your assigned work site.</Text>
      <Button label="Allow location" action={() => void Location.requestForegroundPermissionsAsync().then(async result => {
        if (result.granted) { setState('READY'); await locate(); } else { setState('PERMISSION_DENIED'); await clientEvent('PERMISSION_DENIED'); }
      }).catch(err => setError(message(err)))} />
      <Button quiet label="Open app settings" action={() => void openSettings('app').catch(err => setError(message(err)))} /></Card>}
    {state === 'READY' && <Card>
      <Text style={styles.headline}>{area.message || 'Location ready'}</Text>
      <Button quiet label={busy ? 'Checking GPS…' : 'Check location'} action={() => void locate()} disabled={busy} />
    </Card>}
    <Button label={completed ? 'Attendance complete' : punchType === 'CHECK_IN' ? 'Check in' : 'Check out'} action={() => void locate('camera')}
      disabled={!today?.shift || completed || busy || state !== 'READY' || !area.inside} />
    <Notice text={error} />
    {last && <Card><Text style={styles.headline}>{last.punch_type === 'CHECK_IN' ? 'Checked in' : 'Checked out'}</Text>
      <Text style={styles.body}>{time(last.server_time)} · {last.site.name}</Text>
      <Text style={styles.small}>{last.late_minutes > 0 ? 'Late by ' + last.late_minutes + ' minutes' : last.punch_type === 'CHECK_IN' ? 'On time' : duration(last.worked_minutes ?? 0)}</Text></Card>}
  </Screen>;
}

function Selfie({ today, punchType, report, cancel, done }: {
  today: Today; punchType: PunchType; report: (code: LocationBlock) => Promise<void>; cancel: () => void; done: (result: PunchResult) => void;
}) {
  const [cameraPermission, askCamera] = useCameraPermissions();
  const camera = useRef<CameraView>(null);
  const key = useRef(Crypto.randomUUID());
  const [photo, setPhoto] = useState('');
  useEffect(() => () => removePhoto(photo), [photo]);
  const [cameraReady, setCameraReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function capture() {
    if (!cameraReady || !camera.current || busy) return;
    setBusy(true); setError('');
    try {
      const file = await camera.current.takePictureAsync({ quality: .85 });
      if (!file) throw new Error('The camera did not capture an image.');
      try {
        const context = ImageManipulator.ImageManipulator.manipulate(file.uri);
        if (file.width > 720) context.resize({ width: 720 });
        const rendered = await context.renderAsync();
        const compressed = await rendered.saveAsync({ format: ImageManipulator.SaveFormat.JPEG, compress: .6 });
        setPhoto(compressed.uri);
      } finally { removePhoto(file.uri); }
    } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }
  async function submit() {
    if (!photo || busy) return;
    setBusy(true); setError('');
    try {
      const fix = await freshFix();
      const where = siteStatus(fix, today);
      if (!where.inside) throw new Error(where.message);
      const multipart = new FormData();
      const fields = { idempotency_key: key.current, latitude: fix.latitude, longitude: fix.longitude, accuracy_m: fix.accuracy, altitude_m: fix.altitude,
        location_time: new Date(fix.timestamp).toISOString(), device_time: new Date().toISOString(), provider: fix.provider, is_mocked: fix.mocked, is_rooted: integrity().is_rooted };
      for (const [field, value] of Object.entries(fields)) if (value !== null) multipart.append(field, String(value));
      multipart.append('selfie', { uri: photo, name: 'selfie.jpg', type: 'image/jpeg' } as unknown as Blob);
      done(await api<PunchResult>(punchType === 'CHECK_IN' ? '/attendance/check-in' : '/attendance/check-out', 'POST', multipart));
    } catch (err) {
      if (err instanceof LocationError) await report(err.code);
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) key.current = Crypto.randomUUID();
      setError(message(err));
    } finally { setBusy(false); }
  }
  return <Screen title="Take a selfie">
    {!cameraPermission?.granted ? <Card><Text style={styles.body}>Allow camera access to take your attendance selfie.</Text>
      <Button label={cameraPermission?.canAskAgain === false ? 'Open app settings' : 'Allow camera'} action={() => void (cameraPermission?.canAskAgain === false ? openSettings('app') : askCamera()).catch(err => setError(message(err)))} /></Card>
      : photo ? <><Image source={{ uri: photo }} accessibilityLabel="Selfie preview" style={{ height: 350, borderRadius: 14 }} resizeMode="contain" />
        <Button label={busy ? 'Submitting…' : 'Confirm'} action={() => void submit()} disabled={busy} />
        <Button quiet label="Retake" action={() => { setPhoto(''); setCameraReady(false); setError(''); }} disabled={busy} /></>
        : <><CameraView ref={camera} facing="front" style={{ height: 350, borderRadius: 14, overflow: 'hidden' }} onCameraReady={() => setCameraReady(true)} onMountError={failure => setError(failure.message)} />
          <Button label="Capture" action={() => void capture()} disabled={busy || !cameraReady} /></>}
    <Notice text={error} /><Button quiet label="Cancel" action={cancel} disabled={busy} />
  </Screen>;
}

function businessMonth() {
  const parts = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' }).formatToParts(new Date());
  return parts.find(part => part.type === 'year')!.value + '-' + parts.find(part => part.type === 'month')!.value;
}
function previousMonth(value: string, offset: number) {
  const [year, month] = value.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1 + offset, 1)).toISOString().slice(0, 7);
}
function History() {
  const [month, setMonth] = useState(businessMonth);
  const [data, setData] = useState<Month>();
  const [detail, setDetail] = useState<Day>();
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setError(''); setData(undefined);
    api<Month>('/me/attendance?month=' + month).then(result => { if (live) setData(result); }, err => { if (live) setError(message(err)); });
    return () => { live = false; };
  }, [month]);
  if (detail) return <Screen title={detail.date}><Card><Text style={styles.headline}>{words(detail.status)}</Text>
    <View style={styles.row}><Value label="In" text={time(detail.check_in_at)} /><Value label="Out" text={time(detail.check_out_at)} /></View>
    <View style={styles.row}><Value label="In site" text={detail.check_in_site?.name} /><Value label="Out site" text={detail.check_out_site?.name} /></View>
    <View style={styles.row}><Value label="Worked" text={duration(detail.worked_minutes)} /><Value label="Late" text={detail.late_minutes + ' min'} /></View>
    {detail.is_auto_checkout && <Text style={styles.small}>Automatic check-out</Text>}
    {detail.remarks ? <Text style={styles.small}>{detail.remarks}</Text> : null}
    {detail.punches.filter(punch => punch.selfie_key).map(punch => <Photo key={punch.id} objectKey={punch.selfie_key!} label={words(punch.punch_type) + ' selfie'} />)}
    </Card><Button quiet label="Back to calendar" action={() => setDetail(undefined)} /></Screen>;
  const [year, m] = month.split('-').map(Number);
  const beginning = new Date(Date.UTC(year, m - 1, 1)).getUTCDay();
  const total = new Date(Date.UTC(year, m, 0)).getUTCDate();
  const mapped = new Map(data?.days.map(day => [day.date, day.status]));
  return <Screen title="My attendance"><Card>
    <View style={styles.spread}><Button quiet label="Previous" action={() => setMonth(previousMonth(month, -1))} />
      <Text style={styles.label}>{new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(month + '-01T00:00:00Z'))}</Text>
      <Button quiet label="Next" action={() => setMonth(previousMonth(month, 1))} /></View>
    <View style={styles.calendar}>
      {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((name, index) => <View key={'weekday' + index} style={[styles.day, { backgroundColor: 'transparent' }]}><Text style={styles.label}>{name}</Text></View>)}
      {Array.from({ length: beginning + total }, (_, index) => {
        const day = index - beginning + 1;
        const date = month + '-' + String(day).padStart(2, '0');
        const state = mapped.get(date);
        if (day < 1) return <View key={index} style={[styles.day, { backgroundColor: 'transparent' }]} />;
        return <Pressable key={date} accessibilityRole="button" accessibilityLabel={date + (state ? ' ' + words(state) : ' no record')} disabled={!state}
          style={[styles.day, state && { backgroundColor: statusColors[state] }]} onPress={() => api<Day>('/me/attendance/' + date).then(setDetail, err => setError(message(err)))}>
          <Text style={styles.label}>{day}</Text></Pressable>;
      })}
    </View>
  </Card>
  <Notice text={error} />
  {data ? <Card><Text style={styles.headline}>Month summary</Text>
    {Object.entries(data.summary).map(([key, value]) => <View key={key} style={styles.spread}>
      <View style={styles.row}><View style={{ width: 12, height: 12, borderRadius: 3, backgroundColor: statusColors[key.toUpperCase()] ?? colors.line }} />
        <Text style={styles.body}>{key === 'total_minutes' ? 'Total hours' : words(key)}</Text></View>
      <Text style={styles.label}>{key === 'total_minutes' ? duration(value) : value}</Text>
    </View>)}
  </Card> : <ActivityIndicator color={colors.green} />}
  </Screen>;
}

function Photo({ objectKey, label }: { objectKey: string; label: string }) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  return <>{url ? <Image source={{ uri: url }} accessibilityLabel={label} resizeMode="contain" style={{ height: 160, borderRadius: 10 }} />
    : <Button quiet label={'View ' + label} action={() => api<{ url: string }>('/files/signed-url?key=' + encodeURIComponent(objectKey)).then(result => setUrl(result.url), err => setError(message(err)))} />}
    <Notice text={error} /></>;
}

function Profile({ biometric, setBiometric, signOut }: { biometric: boolean; setBiometric: (value: boolean) => void; signOut: () => Promise<void> }) {
  const [person, setPerson] = useState<Person>();
  const [error, setError] = useState('');
  useEffect(() => { api<Person>('/me/profile').then(setPerson, err => setError(message(err))); }, []);
  async function changeBiometric() {
    try {
      const next = !biometric;
      if (next && (!(await LocalAuthentication.hasHardwareAsync()) || !(await LocalAuthentication.isEnrolledAsync()))) throw new Error('Set up Face ID or a fingerprint in your phone settings.');
      if (next && !(await LocalAuthentication.authenticateAsync({ promptMessage: 'Enable attendance unlock' })).success) return;
      await SecureStore.setItemAsync(biometricsKey, next ? 'yes' : 'no'); setBiometric(next);
    } catch (err) { setError(message(err)); }
  }
  return <Screen title="Profile">
    {person && <Card>{person.profile_photo_key && <Photo objectKey={person.profile_photo_key} label="profile photo" />}
      <Text style={styles.headline}>{person.full_name}</Text>
      <Value label="Employee code" text={person.employee_code} /><Value label="Department" text={person.department?.name} /><Value label="Manager" text={person.manager?.full_name} />
      <Value label="Work sites" text={person.sites?.map(site => site.name).join(', ')} /><Value label="Shift" text={person.shift && person.shift.name + ' · ' + person.shift.start + ' – ' + person.shift.end} />
      <Value label="Device status" text={words(person.device?.status)} /><Value label="App version" text={version} />
    </Card>}
    <Notice text={error} /><Button quiet label={biometric ? 'Turn off biometric unlock' : 'Use biometric unlock'} action={() => void changeBiometric()} />
    <Button quiet label="Sign out" action={() => void signOut()} />
  </Screen>;
}
