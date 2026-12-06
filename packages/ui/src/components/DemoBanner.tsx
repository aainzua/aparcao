import { StyleSheet, Text, View } from 'react-native';
import { colors, radii, spacing } from '../theme';

export type DemoBannerProps = {
  title?: string;
  compact?: boolean;
};

export function DemoBanner({
  title = 'Entorno demo (Sandbox)',
  compact = false,
}: DemoBannerProps) {
  return (
    <View
      style={[styles.container, compact && styles.containerCompact]}
      accessibilityRole="alert"
      accessibilityLabel={`${title}. Simulación: no genera un ticket válido ni autoriza el estacionamiento.`}
    >
      <Text style={[styles.title, compact && styles.titleCompact]}>{title}</Text>
      <Text style={[styles.message, compact && styles.messageCompact]}>
        Simulación: no genera un ticket válido ni autoriza el estacionamiento.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    backgroundColor: colors.warningBg,
    borderWidth: 1,
    borderColor: colors.warningBorder,
    borderRadius: radii.md,
    padding: spacing.md,
    gap: spacing.xs,
  },
  containerCompact: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: 2,
  },
  title: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.warningTitle,
  },
  titleCompact: {
    fontSize: 12,
  },
  message: {
    fontSize: 13,
    color: colors.warningText,
  },
  messageCompact: {
    fontSize: 12,
    lineHeight: 16,
  },
});
