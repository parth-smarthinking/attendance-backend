import { describe, expect, it } from 'vitest';
import { computeDayStatus, type DayFacts } from './status-engine';

const at = (hhmm: string, day = '2026-12-07') => new Date(`${day}T${hhmm}:00+05:30`);
const shift = { graceMin: 10, halfDayMin: 240, fullDayMin: 480 };

const facts = (over: Partial<DayFacts>): DayFacts => ({
  isHoliday: false, isWeekOff: false, checkInAt: null, checkOutAt: null, isAutoCheckout: false, closed: false,
  shift, shiftStartAt: at('09:30'), shiftEndAt: at('18:30'), ...over,
});

describe('status engine (BRD 5.3)', () => {
  it('1: holiday with no punch -> HOLIDAY (beats week off)', () => {
    expect(computeDayStatus(facts({ isHoliday: true, isWeekOff: true })).status).toBe('HOLIDAY');
  });
  it('2: week off with no punch -> WEEK_OFF', () => {
    expect(computeDayStatus(facts({ isWeekOff: true })).status).toBe('WEEK_OFF');
  });
  it('3: no check-in on a working day -> ABSENT', () => {
    expect(computeDayStatus(facts({})).status).toBe('ABSENT');
  });
  it('4: day closed with the session open -> MISSED_CHECKOUT, worked up to shift end', () => {
    const r = computeDayStatus(facts({ checkInAt: at('09:30'), closed: true }));
    expect(r.status).toBe('MISSED_CHECKOUT');
    expect(r.workedMinutes).toBe(540);
  });
  it('4: auto check-out applied -> MISSED_CHECKOUT, even though a check-out time exists', () => {
    const r = computeDayStatus(facts({ checkInAt: at('09:30'), checkOutAt: at('18:30'), isAutoCheckout: true, closed: true }));
    expect(r.status).toBe('MISSED_CHECKOUT');
    expect(r.workedMinutes).toBe(540);
  });
  it('5: worked below half-day minutes -> ABSENT', () => {
    expect(computeDayStatus(facts({ checkInAt: at('09:30'), checkOutAt: at('13:00') })).status).toBe('ABSENT'); // 210 min
  });
  it('6: half-day boundary: 240 min is HALF_DAY, 479 is HALF_DAY, 480 is PRESENT', () => {
    expect(computeDayStatus(facts({ checkInAt: at('09:30'), checkOutAt: at('13:30') })).status).toBe('HALF_DAY');
    expect(computeDayStatus(facts({ checkInAt: at('09:30'), checkOutAt: at('17:29') })).status).toBe('HALF_DAY');
    expect(computeDayStatus(facts({ checkInAt: at('09:30'), checkOutAt: at('17:30') })).status).toBe('PRESENT');
  });
  it('7: inside grace (10 min) is PRESENT, beyond it is LATE with late_minutes from shift start', () => {
    expect(computeDayStatus(facts({ checkInAt: at('09:40'), checkOutAt: at('18:40') })).status).toBe('PRESENT');
    const late = computeDayStatus(facts({ checkInAt: at('09:41'), checkOutAt: at('18:41') }));
    expect(late.status).toBe('LATE');
    expect(late.lateMinutes).toBe(11);
    expect(late.isLate).toBe(true);
  });
  it('late and short day: HALF_DAY wins but is_late is still recorded', () => {
    const r = computeDayStatus(facts({ checkInAt: at('10:30'), checkOutAt: at('15:00') })); // 270 min
    expect(r.status).toBe('HALF_DAY');
    expect(r.isLate).toBe(true);
    expect(r.lateMinutes).toBe(60);
  });
  it('early exit minutes are measured against shift end', () => {
    const r = computeDayStatus(facts({ checkInAt: at('09:00'), checkOutAt: at('17:30') }));
    expect(r.isEarlyExit).toBe(true);
    expect(r.earlyExitMinutes).toBe(60);
  });
  it('open session shows PRESENT, or LATE when late (live status)', () => {
    expect(computeDayStatus(facts({ checkInAt: at('09:35') })).status).toBe('PRESENT');
    expect(computeDayStatus(facts({ checkInAt: at('10:15') })).status).toBe('LATE');
  });
  it('punching on a week off or holiday is PRESENT with worked_on_off_day', () => {
    const r = computeDayStatus(facts({ isWeekOff: true, checkInAt: at('10:00'), checkOutAt: at('12:00') }));
    expect(r.status).toBe('PRESENT');
    expect(r.workedOnOffDay).toBe(true);
    expect(r.isLate).toBe(false);
  });
  it('night shift worked minutes span midnight', () => {
    const r = computeDayStatus(facts({
      shiftStartAt: at('22:00'), shiftEndAt: at('06:00', '2026-12-08'), checkInAt: at('22:00'), checkOutAt: at('06:00', '2026-12-08'),
    }));
    expect(r.status).toBe('PRESENT');
    expect(r.workedMinutes).toBe(480);
  });
  it('overtime minutes beyond the full-day minutes are stored for Phase 2', () => {
    expect(computeDayStatus(facts({ checkInAt: at('09:30'), checkOutAt: at('19:30') })).overtimeMinutes).toBe(120);
  });
});
