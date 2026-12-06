import { SDK_VERSION } from '@aparcao/parking-sdk';
import { DemoBanner, colors, radii, spacing } from '@aparcao/ui';
import { StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

export default function HomeScreen() {
  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.brand}>
          aparcao<Text style={styles.brandDot}>.</Text>
        </Text>
        <View style={styles.cityBadge}>
          <Text style={styles.cityText}>Zaragoza</Text>
        </View>
      </View>

      <DemoBanner />

      <View style={styles.placeholder}>
        <Text style={styles.placeholderTitle}>Base móvil lista (SDK v{SDK_VERSION})</Text>
        <Text style={styles.placeholderSubtitle}>
          El mapa interactivo y el selector de tramos se conectarán al SDK en S1-07.
        </Text>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    gap: spacing.lg,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
  },
  brand: {
    fontSize: 22,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  brandDot: {
    color: colors.primary,
  },
  cityBadge: {
    backgroundColor: colors.primarySoft,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radii.pill,
  },
  cityText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.primaryText,
  },
  placeholder: {
    flex: 1,
    backgroundColor: colors.surface,
    borderRadius: radii.xl,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
    gap: spacing.sm,
  },
  placeholderTitle: {
    fontSize: 17,
    fontWeight: '700',
    color: colors.textPrimary,
    textAlign: 'center',
  },
  placeholderSubtitle: {
    fontSize: 14,
    color: colors.textMuted,
    textAlign: 'center',
  },
});
