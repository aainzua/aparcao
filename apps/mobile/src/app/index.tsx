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

      <View style={styles.demoBanner} accessibilityRole="text">
        <Text style={styles.demoBannerTitle}>Entorno demo (Sandbox)</Text>
        <Text style={styles.demoBannerText}>
          Simulación: no genera un ticket válido ni autoriza el estacionamiento.
        </Text>
      </View>

      <View style={styles.placeholder}>
        <Text style={styles.placeholderTitle}>Base móvil lista (S1-01)</Text>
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
    backgroundColor: '#f8fafc',
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 16,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#ffffff',
    borderRadius: 14,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  brand: {
    fontSize: 22,
    fontWeight: '700',
    color: '#17212b',
  },
  brandDot: {
    color: '#2563eb',
  },
  cityBadge: {
    backgroundColor: '#eff6ff',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  cityText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#1d4ed8',
  },
  demoBanner: {
    backgroundColor: '#fffbeb',
    borderWidth: 1,
    borderColor: '#fde68a',
    borderRadius: 12,
    padding: 12,
    gap: 4,
  },
  demoBannerTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#92400e',
  },
  demoBannerText: {
    fontSize: 13,
    color: '#78350f',
  },
  placeholder: {
    flex: 1,
    backgroundColor: '#ffffff',
    borderRadius: 18,
    borderWidth: 1,
    borderColor: '#e2e8f0',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 8,
  },
  placeholderTitle: {
    fontSize: 17,
    fontWeight: '700',
    color: '#17212b',
    textAlign: 'center',
  },
  placeholderSubtitle: {
    fontSize: 14,
    color: '#64748b',
    textAlign: 'center',
  },
});
