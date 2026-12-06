import { Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, radii, spacing } from '../theme';

export type FloatingHeaderProps = {
  cityName: string;
  onPressCity: () => void;
  onPressMenu: () => void;
  hasBadge?: boolean;
};

/** Cabecera flotante sobre el mapa alineada con concepto.svg (`aparcao.`, ciudad y menú). */
export function FloatingHeader({
  cityName,
  onPressCity,
  onPressMenu,
  hasBadge = false,
}: FloatingHeaderProps) {
  return (
    <View style={styles.card}>
      <Text style={styles.brand} accessibilityRole="header">
        aparcao<Text style={styles.brandDot}>.</Text>
      </Text>

      <View style={styles.actions}>
        <Pressable
          onPress={onPressCity}
          style={({ pressed }) => [styles.cityButton, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel={`Ciudad seleccionada: ${cityName}. Cambiar ciudad`}
          hitSlop={6}
        >
          <Text style={styles.cityText}>
            {cityName} ⌄
          </Text>
        </Pressable>

        <Pressable
          onPress={onPressMenu}
          style={({ pressed }) => [styles.menuButton, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel="Abrir menú y cuenta"
          hitSlop={6}
        >
          <Text style={styles.menuText}>Menú</Text>
          {hasBadge ? <View style={styles.badgeDot} /> : null}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    borderWidth: 1,
    borderColor: colors.border,
    shadowColor: colors.textPrimary,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.08,
    shadowRadius: 8,
    elevation: 3,
    gap: spacing.sm,
  },
  brand: {
    fontSize: 22,
    fontWeight: '700',
    color: colors.textPrimary,
    letterSpacing: -0.4,
  },
  brandDot: {
    color: colors.primary,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.xs + 2,
    flexShrink: 1,
  },
  cityButton: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs + 2,
    borderRadius: radii.pill,
    backgroundColor: colors.surfaceMuted,
  },
  cityText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  menuButton: {
    minHeight: 44,
    minWidth: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.sm + 4,
    paddingVertical: spacing.xs + 2,
    borderRadius: radii.pill,
    backgroundColor: colors.primarySoft,
    gap: 5,
  },
  menuText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.primaryText,
  },
  badgeDot: {
    width: 7,
    height: 7,
    borderRadius: radii.pill,
    backgroundColor: colors.orangeZone,
  },
  pressed: {
    opacity: 0.78,
  },
});
