import { Transform } from 'class-transformer';

/** "true"/"1" -> true, "false"/"0" -> false, anything else untouched (validator rejects it). */
export const ToBoolean = () =>
  Transform(({ value }) => (value === 'true' || value === '1' ? true : value === 'false' || value === '0' ? false : value));

/** Query-string list: "A,B" or repeated ?x=A&x=B -> ['A','B']. */
export const ToList = () =>
  Transform(({ value }) =>
    value === undefined || value === '' ? undefined : (Array.isArray(value) ? value : String(value).split(',')).map((s: string) => s.trim()).filter(Boolean),
  );

export const YMD = /^\d{4}-\d{2}-\d{2}$/;
export const YM = /^\d{4}-(0[1-9]|1[0-2])$/;
