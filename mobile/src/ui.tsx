import { StyleSheet, Text, View, Pressable, TextInput, type TextInputProps, type ViewStyle, type StyleProp } from 'react-native';
import type { ReactNode } from 'react';

export const colors = { bg: '#eef5f0', card: '#ffffff', text: '#172c25', muted: '#4d645a', line: '#d4e2db', green: '#226350', red: '#8f392f', orange: '#8f4d17' };
export const statusColors: Record<string, string> = { PRESENT: '#e1f1e5', LATE: '#ffefcf', HALF_DAY: '#f9dfcb', ABSENT: '#f8dfda', MISSED_CHECKOUT: '#eadef5', WEEK_OFF: '#e5eae8', HOLIDAY: '#dcebf7' };
export const words = (value?: string | null) => value ? value.toLowerCase().replaceAll('_', ' ').replace(/^./, v => v.toUpperCase()) : '—';
export function time(value?: string | null) {
  return value ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' }).format(new Date(value)) : '—';
}
export function duration(minutes = 0) { return Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm'; }
export function Button({ label, action, disabled, quiet = false, style }: { label: string; action: () => void; disabled?: boolean; quiet?: boolean; style?: StyleProp<ViewStyle> }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} onPress={action} disabled={disabled} style={[styles.button, quiet && styles.quiet, disabled && styles.disabled, style]}>
    <Text style={[styles.buttonText, quiet && { color: colors.green }]}>{label}</Text>
  </Pressable>;
}
export function Input({ label, ...props }: TextInputProps & { label: string }) {
  return <View style={styles.field}><Text style={styles.label}>{label}</Text><TextInput accessibilityLabel={label} placeholderTextColor={colors.muted} {...props} style={[styles.input, props.style]} /></View>;
}
export function Card({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) { return <View style={[styles.card, style]}>{children}</View>; }
export function Notice({ text }: { text?: string | null }) { return text ? <Text accessibilityRole="alert" style={styles.notice}>{text}</Text> : null; }
export function Value({ label, text }: { label: string; text?: string | null }) {
  return <View style={styles.value}><Text style={styles.label}>{label}</Text><Text style={styles.body}>{text || '—'}</Text></View>;
}
export const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  scroll: { padding: 20, gap: 14, paddingBottom: 26 },
  header: { padding: 20, paddingBottom: 10, gap: 7 },
  title: { fontSize: 31, letterSpacing: -1.1, color: colors.text, fontWeight: '700' },
  headline: { fontSize: 22, letterSpacing: -.4, color: colors.text, fontWeight: '700' },
  label: { fontSize: 13, color: colors.muted, fontWeight: '600' },
  body: { fontSize: 16, lineHeight: 23, color: colors.text },
  small: { fontSize: 13, lineHeight: 19, color: colors.muted },
  brand: { color: colors.green, fontSize: 19, fontWeight: '800', letterSpacing: -.5 },
  card: { padding: 15, gap: 11, backgroundColor: colors.card, borderRadius: 15, borderColor: colors.line, borderWidth: 1 },
  button: { paddingHorizontal: 16, paddingVertical: 13, minHeight: 46, borderRadius: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.green },
  buttonText: { color: '#fff', fontWeight: '700', fontSize: 15 },
  quiet: { backgroundColor: '#e2efe8' }, disabled: { opacity: .5 },
  notice: { padding: 12, borderRadius: 8, backgroundColor: '#f9e9e3', color: colors.red, fontSize: 14, lineHeight: 20 },
  field: { gap: 5 },
  input: { borderWidth: 1, borderColor: colors.line, borderRadius: 9, padding: 12, minHeight: 46, color: colors.text, backgroundColor: '#fff', fontSize: 17 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 9 }, spread: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 9 },
  value: { gap: 3, flex: 1 },
  tabs: { flexDirection: 'row', gap: 8, paddingHorizontal: 14, paddingVertical: 9, backgroundColor: '#f9fcfa', borderTopColor: colors.line, borderTopWidth: 1 },
  tab: { flex: 1, paddingVertical: 9, alignItems: 'center', justifyContent: 'center', minHeight: 42, borderRadius: 9 },
  day: { width: '13.4%', margin: '.43%', aspectRatio: 1, borderRadius: 7, justifyContent: 'center', alignItems: 'center', backgroundColor: '#f0f3f1' },
  calendar: { flexDirection: 'row', flexWrap: 'wrap' },
});
