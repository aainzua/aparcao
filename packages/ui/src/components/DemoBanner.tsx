import { StyleSheet, Text, View } from 'react-native';
import { colors, radii, spacing } from '../theme';

export type DemoBannerProps = {
  title?: string;
};

export function DemoBanner({ title = 'Entorno demo (Sandbox)' }: DemoBannerProps) {
  return (
    <View style={styles.container} accessibilityRole="text">
      <Text style={styles.title}>{title}</Text>
      <Text style={styles.message}>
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
  title: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.warningTitle,
  },
  message: {
    fontSize: 13,
    color: colors.warningText,
  },
});
