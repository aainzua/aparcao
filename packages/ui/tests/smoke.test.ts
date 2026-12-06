import { describe, expect, it } from 'vitest';
import { colors, radii, spacing, theme } from '../src/theme';

describe('@aparcao/ui theme smoke', () => {
  it('exposes consistent design tokens aligned with concepto.svg', () => {
    expect(colors.primary).toBe('#2563eb');
    expect(colors.textPrimary).toBe('#17212b');
    expect(radii.pill).toBe(999);
    expect(spacing.lg).toBe(16);
    expect(theme.colors).toBe(colors);
  });
});
