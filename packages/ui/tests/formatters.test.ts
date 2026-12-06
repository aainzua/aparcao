import { describe, expect, it } from 'vitest';
import {
  formatClockTime,
  formatCountdown,
  formatDurationSpanish,
  formatElapsed,
  formatEur,
  formatPlateDisplay,
  formatShortDate,
  formatShortDateTime,
} from '../src/formatters';

describe('@aparcao/ui formatters', () => {
  it('formats euro amounts in Spanish decimal convention', () => {
    expect(formatEur(120)).toBe('1,20 €');
    expect(formatEur(1500)).toBe('15,00 €');
    expect(formatEur(0)).toBe('0,00 €');
    expect(formatEur(-35)).toBe('-0,35 €');
    expect(formatEur(Number.NaN)).toBe('0,00 €');
  });

  it('formats durations aligned with concepto.svg', () => {
    expect(formatDurationSpanish(3600)).toBe('1 h 00 min');
    expect(formatDurationSpanish(5400)).toBe('1 h 30 min');
    expect(formatDurationSpanish(8100)).toBe('2 h 15 min');
    expect(formatDurationSpanish(2700)).toBe('45 min');
    expect(formatDurationSpanish(0)).toBe('0 min');
    expect(formatDurationSpanish(-120)).toBe('0 min');
  });

  it('formats countdowns and elapsed timers as HH:MM:SS clamped at zero', () => {
    expect(formatCountdown(3661)).toBe('01:01:01');
    expect(formatCountdown(0)).toBe('00:00:00');
    expect(formatCountdown(-45)).toBe('00:00:00');
    expect(formatElapsed(905)).toBe('00:15:05');
    expect(formatElapsed(-10)).toBe('00:00:00');
  });

  it('normalizes Spanish plates cleanly', () => {
    expect(formatPlateDisplay(' 1234abc ')).toBe('1234 ABC');
    expect(formatPlateDisplay('1234-abc')).toBe('1234 ABC');
    expect(formatPlateDisplay('z-9876-ab')).toBe('Z-9876-AB');
  });

  it('formats timestamps gracefully on valid and invalid ISO inputs', () => {
    const validIso = '2026-12-06T12:30:00.000Z';
    expect(formatClockTime(validIso)).toMatch(/^\d{2}:\d{2}$/);
    expect(formatShortDate(validIso)).toMatch(/^\d{2}\/\d{2}\/2026$/);
    expect(formatShortDateTime(validIso)).toMatch(/^\d{2}\/\d{2} \d{2}:\d{2}$/);
    expect(formatClockTime('not-a-date')).toBe('--:--');
    expect(formatShortDate('not-a-date')).toBe('not-a-date');
  });
});
