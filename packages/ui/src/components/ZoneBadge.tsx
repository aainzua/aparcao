import { StyleSheet, Text, View } from 'react-native';
import { colors, radii, spacing } from '../theme';

export type ZoneBadgeProps = {
  code: string;
  regulationType?: string;
};

/** Distintivo de código de zona regulada (azul o naranja). */
export function ZoneBadge({ code, regulationType }: ZoneBadgeProps) {
  const isOrange = regulationType?.toUpperCase().includes('NARANJA') ?? false;

  return (
    <View
      style={[styles.badge, isOrange ? styles.orangeBadge : styles.blueBadge]}
      accessibilityRole="text"
      accessibilityLabel={`Código de zona ${code}`}
    >
      <Text style={[styles.text, isOrange ? styles.orangeText : styles.blueText]}>
        {code}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs + 2,
    borderRadius: radii.sm,
    alignSelf: 'flex-start',
  },
  blueBadge: {
    backgroundColor: colors.primarySoft,
  },
  orangeBadge: {
    backgroundColor: colors.orangeZoneSoft,
  },
  text: {
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: 0.4,
  },
  blueText: {
    color: colors.primaryText,
  },
  orangeText: {
    color: colors.orangeZoneText,
  },
});
