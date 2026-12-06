import type {
  Money,
  ParkingZone,
  TariffOption,
  TimeStepOption,
  VehicleRef,
} from '@aparcao/parking-sdk';
import {
  BottomSheetCard,
  DurationStepper,
  PrimaryButton,
  ZoneBadge,
  colors,
  formatClockTime,
  formatDurationSpanish,
  formatEur,
  formatPlateDisplay,
  radii,
  spacing,
} from '@aparcao/ui';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { getZoneDisplayParts } from '../parking-model';
import type { FeedbackBanner } from '../useParkingController';

export type ParkBottomSheetProps = {
  selectedZone: ParkingZone | null;
  gpsZoneCode: string | null;
  zoneConfirmedManually: boolean;
  onConfirmZoneManually: () => void;
  selectedVehicle: VehicleRef;
  onOpenVehicles: () => void;
  availableTariffs: readonly TariffOption[];
  selectedTariffRef: string | undefined;
  onSelectTariff: (tariffRef: string) => void;
  timeSteps: readonly TimeStepOption[];
  selectedStepIndex: number;
  selectedStep: TimeStepOption | null;
  onStepDuration: (delta: -1 | 1) => void;
  showBalance: boolean;
  canRecharge: boolean;
  balance: Money | null;
  hasInsufficientBalance: boolean;
  onOpenRecharge: () => void;
  isPreparing: boolean;
  prepareError: string | null;
  onRetryPrepare: () => void;
  canStart: boolean;
  isSubmitting: boolean;
  feedback: FeedbackBanner | null;
  onFeedbackAction: (
    actionKind: NonNullable<FeedbackBanner['actionKind']>,
  ) => void;
  onDismissFeedback: () => void;
  onStartParking: () => void;
};

/** Bottom Sheet en Modo Aparcar alineado con concepto.svg. */
export function ParkBottomSheet({
  selectedZone,
  gpsZoneCode,
  zoneConfirmedManually,
  onConfirmZoneManually,
  selectedVehicle,
  onOpenVehicles,
  availableTariffs,
  selectedTariffRef,
  onSelectTariff,
  timeSteps,
  selectedStepIndex,
  selectedStep,
  onStepDuration,
  showBalance,
  canRecharge,
  balance,
  hasInsufficientBalance,
  onOpenRecharge,
  isPreparing,
  prepareError,
  onRetryPrepare,
  canStart,
  isSubmitting,
  feedback,
  onFeedbackAction,
  onDismissFeedback,
  onStartParking,
}: ParkBottomSheetProps) {
  const zoneParts =
    selectedZone !== null
      ? getZoneDisplayParts(selectedZone)
      : { title: 'Sin zona', subtitle: 'Selecciona en el mapa' };

  const isSameAsGps =
    selectedZone !== null &&
    gpsZoneCode !== null &&
    selectedZone.localZoneCode === gpsZoneCode;

  const activeTariffRef =
    selectedTariffRef ?? availableTariffs[0]?.tariffRef ?? undefined;

  const durationLabel =
    selectedStep !== null
      ? formatDurationSpanish(selectedStep.durationSeconds)
      : isPreparing
        ? 'Calculando…'
        : '--';

  const priceLabel =
    selectedStep !== null ? formatEur(selectedStep.cost.minorUnits) : '--';

  const endSubtitle =
    selectedStep !== null
      ? `Hasta las ${formatClockTime(selectedStep.endAt)}`
      : undefined;

  const ctaLabel =
    selectedStep !== null
      ? `Aparcar ahora · ${priceLabel}`
      : 'Aparcar ahora';

  const ctaDisabled =
    !canStart ||
    !zoneConfirmedManually ||
    isPreparing ||
    prepareError !== null ||
    selectedStep === null ||
    isSubmitting;

  return (
    <BottomSheetCard>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        bounces={false}
        showsVerticalScrollIndicator={false}
      >
        {/* Cabecera de zona (ESTÁS EN Zona azul + badge ESRO) */}
        <View style={styles.zoneHeaderRow}>
          <View style={styles.zoneTitleCol}>
            <Text style={styles.eyebrow}>
              {isSameAsGps ? 'ESTÁS EN' : 'ZONA SELECCIONADA'}
            </Text>
            <View style={styles.zoneTitleLine}>
              <Text style={styles.zoneTitle}>{zoneParts.title}</Text>
              <Text style={styles.zoneSubtitle}>· {zoneParts.subtitle}</Text>
            </View>
          </View>
          {selectedZone !== null ? (
            <ZoneBadge
              code={selectedZone.localZoneCode}
              regulationType={selectedZone.regulationType}
            />
          ) : null}
        </View>

        {/* Confirmación manual de zona (nunca cobrar solo por GPS) */}
        <Pressable
          onPress={onConfirmZoneManually}
          style={({ pressed }) => [
            styles.confirmZoneBox,
            zoneConfirmedManually
              ? styles.confirmZoneBoxConfirmed
              : styles.confirmZoneBoxPending,
            pressed && styles.pressed,
          ]}
          accessibilityRole="checkbox"
          accessibilityLabel={
            zoneConfirmedManually
              ? `Zona ${selectedZone?.localZoneCode ?? ''} confirmada manualmente. Prevalece la señalización física de la calle.`
              : `Confirmar zona ${selectedZone?.localZoneCode ?? ''} comprobando la señalización física de la calle.`
          }
          accessibilityState={{ checked: zoneConfirmedManually }}
        >
          <View
            style={[
              styles.checkbox,
              zoneConfirmedManually && styles.checkboxChecked,
            ]}
          >
            {zoneConfirmedManually ? (
              <Text style={styles.checkboxMark}>✓</Text>
            ) : null}
          </View>
          <View style={styles.confirmZoneTextCol}>
            <Text style={styles.confirmZoneTitle}>
              {zoneConfirmedManually
                ? 'Zona confirmada por el usuario'
                : 'Confirma la zona antes de iniciar'}
            </Text>
            <Text style={styles.confirmZoneHint}>
              Prevalece la señalización física de la calle. No dependas solo del GPS.
            </Text>
          </View>
        </Pressable>

        {/* Selector de tarifa si hay varias */}
        {availableTariffs.length > 1 ? (
          <View style={styles.tariffRow} accessibilityRole="radiogroup">
            {availableTariffs.map((tariff) => {
              const selected = tariff.tariffRef === activeTariffRef;
              return (
                <Pressable
                  key={tariff.tariffRef}
                  onPress={() => onSelectTariff(tariff.tariffRef)}
                  style={[
                    styles.tariffChip,
                    selected && styles.tariffChipSelected,
                  ]}
                  accessibilityRole="radio"
                  accessibilityLabel={`Tarifa ${tariff.label}${tariff.refundable ? ', con reembolso al parar' : ', sin reembolso'}`}
                  accessibilityState={{ checked: selected }}
                >
                  <Text
                    style={[
                      styles.tariffLabel,
                      selected && styles.tariffLabelSelected,
                    ]}
                  >
                    {tariff.label}
                  </Text>
                  <Text style={styles.tariffMeta}>
                    {tariff.refundable ? 'Reembolsable' : 'Sin reembolso'}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {/* Tarjeta de matrícula (1234 ABC + Cambiar) */}
        <Pressable
          onPress={onOpenVehicles}
          style={({ pressed }) => [styles.plateCard, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel={`Matrícula seleccionada ${formatPlateDisplay(selectedVehicle.plate)}. Cambiar vehículo`}
        >
          <View style={styles.plateInfo}>
            <Text style={styles.plateCountry}>{selectedVehicle.country}</Text>
            <Text style={styles.plateText}>
              {formatPlateDisplay(selectedVehicle.plate)}
            </Text>
          </View>
          <Text style={styles.plateChangeText}>Cambiar</Text>
        </Pressable>

        {/* Stepper de duración y precio en vivo */}
        <DurationStepper
          label="Duración"
          durationLabel={durationLabel}
          priceLabel={priceLabel}
          subtitle={endSubtitle}
          canDecrement={selectedStepIndex > 0}
          canIncrement={selectedStepIndex < timeSteps.length - 1}
          onDecrement={() => onStepDuration(-1)}
          onIncrement={() => onStepDuration(1)}
          disabled={isPreparing || isSubmitting || timeSteps.length === 0}
        />

        {/* Saldo disponible del operador (oculto si el proveedor no declara BALANCE) */}
        {showBalance ? (
          <View
            style={[
              styles.balanceRow,
              hasInsufficientBalance && styles.balanceRowInsufficient,
            ]}
          >
            <View style={styles.balanceTextCol}>
              <Text style={styles.balanceLabel}>Saldo operador (simulado)</Text>
              <Text
                style={[
                  styles.balanceValue,
                  hasInsufficientBalance && styles.balanceValueInsufficient,
                ]}
              >
                {balance !== null ? formatEur(balance.minorUnits) : '--'}
                {hasInsufficientBalance ? ' · Insuficiente' : ''}
              </Text>
            </View>
            {canRecharge ? (
              <Pressable
                onPress={onOpenRecharge}
                style={({ pressed }) => [
                  styles.rechargeButton,
                  pressed && styles.pressed,
                ]}
                accessibilityRole="button"
                accessibilityLabel="Recargar saldo simulado"
              >
                <Text style={styles.rechargeButtonText}>Recargar</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* Error de cotización */}
        {prepareError !== null ? (
          <View style={styles.errorBox} accessibilityRole="alert">
            <Text style={styles.errorText}>{prepareError}</Text>
            <Pressable
              onPress={onRetryPrepare}
              style={styles.inlineHitTarget}
              accessibilityRole="button"
              accessibilityLabel="Reintentar cotización"
              hitSlop={8}
            >
              <Text style={styles.inlineLink}>Reintentar</Text>
            </Pressable>
          </View>
        ) : null}

        {/* Feedback de operación */}
        {feedback !== null ? (
          <View
            style={[
              styles.feedbackBox,
              feedback.tone === 'error'
                ? styles.feedbackError
                : feedback.tone === 'warning'
                  ? styles.feedbackWarning
                  : feedback.tone === 'success'
                    ? styles.feedbackSuccess
                    : styles.feedbackInfo,
            ]}
            accessibilityRole="alert"
          >
            <Text style={styles.feedbackText}>{feedback.message}</Text>
            <View style={styles.feedbackActions}>
              {feedback.actionKind !== undefined ? (
                <Pressable
                  onPress={() => onFeedbackAction(feedback.actionKind!)}
                  style={styles.inlineHitTarget}
                  accessibilityRole="button"
                  hitSlop={8}
                >
                  <Text style={styles.inlineLink}>
                    {feedback.actionKind === 'open-recharge'
                      ? 'Recargar saldo'
                      : feedback.actionKind === 'reconcile'
                        ? 'Comprobar estado'
                        : 'Actualizar'}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                onPress={onDismissFeedback}
                style={styles.inlineHitTarget}
                accessibilityRole="button"
                accessibilityLabel="Cerrar aviso"
                hitSlop={8}
              >
                <Text style={styles.dismissText}>Cerrar</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {/* CTA principal */}
        <PrimaryButton
          label={ctaLabel}
          onPress={onStartParking}
          disabled={ctaDisabled}
          loading={isSubmitting}
          accessibilityHint={
            !zoneConfirmedManually
              ? 'Primero confirma manualmente la zona en el recuadro superior'
              : 'Inicia un estacionamiento simulado'
          }
        />
      </ScrollView>
    </BottomSheetCard>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flexGrow: 0,
    flexShrink: 1,
  },
  content: {
    gap: spacing.sm + 2,
  },
  zoneHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  zoneTitleCol: {
    flex: 1,
    gap: 2,
  },
  eyebrow: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.textMuted,
    letterSpacing: 0.5,
  },
  zoneTitleLine: {
    flexDirection: 'row',
    alignItems: 'baseline',
    flexWrap: 'wrap',
    gap: 4,
  },
  zoneTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  zoneSubtitle: {
    fontSize: 13,
    fontWeight: '500',
    color: colors.textSecondary,
  },
  confirmZoneBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.sm,
  },
  confirmZoneBoxPending: {
    backgroundColor: colors.warningBg,
    borderColor: colors.warningBorder,
  },
  confirmZoneBoxConfirmed: {
    backgroundColor: colors.successSoft,
    borderColor: colors.success,
  },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 2,
    borderColor: colors.warningTitle,
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxChecked: {
    borderColor: colors.success,
    backgroundColor: colors.success,
  },
  checkboxMark: {
    color: colors.surface,
    fontSize: 13,
    fontWeight: '800',
  },
  confirmZoneTextCol: {
    flex: 1,
    gap: 1,
  },
  confirmZoneTitle: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  confirmZoneHint: {
    fontSize: 11,
    color: colors.textSecondary,
  },
  tariffRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  tariffChip: {
    flexGrow: 1,
    flexBasis: 120,
    minHeight: 44,
    justifyContent: 'center',
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceMuted,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs + 2,
  },
  tariffChipSelected: {
    borderColor: colors.primary,
    backgroundColor: colors.primarySoft,
  },
  tariffLabel: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  tariffLabelSelected: {
    color: colors.primaryText,
  },
  tariffMeta: {
    fontSize: 11,
    color: colors.textSecondary,
  },
  plateCard: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    borderWidth: 1,
    borderColor: colors.border,
  },
  plateInfo: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  plateCountry: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.surface,
    backgroundColor: colors.primaryText,
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 4,
    overflow: 'hidden',
  },
  plateText: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.textPrimary,
    letterSpacing: 0.6,
  },
  plateChangeText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.primaryText,
  },
  balanceRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.background,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  balanceRowInsufficient: {
    backgroundColor: colors.dangerSoft,
    borderColor: colors.danger,
  },
  balanceTextCol: {
    flex: 1,
    minWidth: 150,
    gap: 1,
  },
  balanceLabel: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.textMuted,
  },
  balanceValue: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  balanceValueInsufficient: {
    color: colors.dangerText,
  },
  rechargeButton: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: colors.primarySoft,
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radii.pill,
  },
  rechargeButtonText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.primaryText,
  },
  errorBox: {
    backgroundColor: colors.dangerSoft,
    borderRadius: radii.sm,
    padding: spacing.sm,
    gap: spacing.xs,
  },
  errorText: {
    fontSize: 12,
    color: colors.dangerText,
  },
  feedbackBox: {
    borderRadius: radii.sm,
    borderWidth: 1,
    padding: spacing.sm + 2,
    gap: spacing.xs,
  },
  feedbackInfo: {
    backgroundColor: colors.primarySoft,
    borderColor: colors.blueZone,
  },
  feedbackSuccess: {
    backgroundColor: colors.successSoft,
    borderColor: colors.success,
  },
  feedbackWarning: {
    backgroundColor: colors.warningBg,
    borderColor: colors.warningBorder,
  },
  feedbackError: {
    backgroundColor: colors.dangerSoft,
    borderColor: colors.danger,
  },
  feedbackText: {
    fontSize: 12,
    color: colors.textPrimary,
    fontWeight: '500',
  },
  feedbackActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  inlineHitTarget: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    alignItems: 'center',
  },
  inlineLink: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.primaryText,
  },
  dismissText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  pressed: {
    opacity: 0.8,
  },
});
