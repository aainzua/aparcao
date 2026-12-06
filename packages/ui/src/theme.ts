export const colors = {
  background: '#f8fafc',
  mapBackdrop: '#e8ece8',
  surface: '#ffffff',
  surfaceMuted: '#f1f5f9',
  border: '#e2e8f0',
  textPrimary: '#17212b',
  textSecondary: '#475569',
  textMuted: '#64748b',
  primary: '#2563eb',
  primarySoft: '#dbeafe',
  primaryText: '#1d4ed8',
  orangeZone: '#f97316',
  warningBg: '#fffbeb',
  warningBorder: '#fde68a',
  warningTitle: '#92400e',
  warningText: '#78350f',
} as const;

export const radii = {
  sm: 7,
  md: 10,
  lg: 14,
  xl: 18,
  pill: 999,
} as const;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
} as const;

export const theme = {
  colors,
  radii,
  spacing,
} as const;
