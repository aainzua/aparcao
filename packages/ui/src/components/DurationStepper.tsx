import { Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, radii, spacing } from '../theme';

export type DurationStepperProps = {
  label?: string;
  durationLabel: string;
  priceLabel: string;
  subtitle?: string;
  canDecrement: boolean;
  canIncrement: boolean;
  onDecrement: () => void;
  onIncrement: () => void;
  disabled?: boolean;
};

/** Selector de duración por tramos discretos (`− 1 h 00 min +`) con importe en vivo. */
export function DurationStepper({
  label = 'Duración',
  durationLabel,
  priceLabel,
  subtitle,
  canDecrement,
  canIncrement,
  onDecrement,
  onIncrement,
  disabled = false,
}: DurationStepperProps) {
  const decrementDisabled = disabled || !canDecrement;
  const incrementDisabled = disabled || !canIncrement;

  return (
    <View style={styles.container}>
      <View style={styles.infoColumn}>
        <Text style={styles.label}>{label}</Text>
        <View style={styles.valueRow}>
          <Text
            style={styles.duration}
            accessibilityLabel={`Duración seleccionada ${durationLabel}`}
          >
            {durationLabel}
          </Text>
          <View style={styles.pricePill}>
            <Text
              style={styles.priceText}
              accessibilityLabel={`Importe ${priceLabel}`}
            >
              {priceLabel}
            </Text>
          </View>
        </View>
        {subtitle ? <Text style={styles.subtitle}>{subtitle}</Text> : null}
      </View>

      <View style={styles.controlsRow}>
        <Pressable
          onPress={onDecrement}
          disabled={decrementDisabled}
          style={({ pressed }) => [
            styles.stepButton,
            decrementDisabled && styles.stepButtonDisabled,
            pressed && !decrementDisabled && styles.stepButtonPressed,
          ]}
          accessibilityRole="button"
          accessibilityLabel="Reducir duración"
          accessibilityState={{ disabled: decrementDisabled }}
          hitSlop={6}
        >
          <Text
            style={[
              styles.stepSymbol,
              decrementDisabled && styles.stepSymbolDisabled,
            ]}
          >
            −
          </Text>
        </Pressable>

        <Pressable
          onPress={onIncrement}
          disabled={incrementDisabled}
          style={({ pressed }) => [
            styles.stepButton,
            incrementDisabled && styles.stepButtonDisabled,
            pressed && !incrementDisabled && styles.stepButtonPressed,
          ]}
          accessibilityRole="button"
          accessibilityLabel="Aumentar duración"
          accessibilityState={{ disabled: incrementDisabled }}
          hitSlop={6}
        >
          <Text
            style={[
              styles.stepSymbol,
              incrementDisabled && styles.stepSymbolDisabled,
            ]}
          >
            +
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  infoColumn: {
    flex: 1,
    gap: 3,
  },
  label: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textMuted,
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  valueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  duration: {
    fontSize: 22,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  pricePill: {
    backgroundColor: colors.primarySoft,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 3,
    borderRadius: radii.pill,
  },
  priceText: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.primaryText,
  },
  subtitle: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  controlsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  stepButton: {
    width: 44,
    height: 44,
    borderRadius: radii.md,
    backgroundColor: colors.surfaceMuted,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepButtonDisabled: {
    opacity: 0.4,
  },
  stepButtonPressed: {
    backgroundColor: colors.border,
  },
  stepSymbol: {
    fontSize: 22,
    fontWeight: '700',
    color: colors.textPrimary,
    lineHeight: 24,
  },
  stepSymbolDisabled: {
    color: colors.textMuted,
  },
});
