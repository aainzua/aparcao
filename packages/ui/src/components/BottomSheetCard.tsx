import type { ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { colors, radii, spacing } from '../theme';

export type BottomSheetCardProps = {
  children: ReactNode;
};

/** Contenedor inferior estilo Bottom Sheet con tirador superior fiel a concepto.svg. */
export function BottomSheetCard({ children }: BottomSheetCardProps) {
  return (
    <View style={styles.sheet}>
      <View style={styles.handleRow}>
        <View style={styles.handle} />
      </View>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  sheet: {
    flexShrink: 1,
    maxHeight: '100%',
    backgroundColor: colors.surface,
    borderTopLeftRadius: radii.xl,
    borderTopRightRadius: radii.xl,
    borderTopWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.md,
    shadowColor: colors.textPrimary,
    shadowOffset: { width: 0, height: -4 },
    shadowOpacity: 0.08,
    shadowRadius: 12,
    elevation: 8,
  },
  handleRow: {
    alignItems: 'center',
    paddingBottom: spacing.sm,
  },
  handle: {
    width: 44,
    height: 4,
    borderRadius: radii.pill,
    backgroundColor: colors.handle,
  },
});
