import type {
  Money,
  ParkingReceipt,
  ParkingSession,
  PreparedOperation,
  TimeStepOption,
} from '@aparcao/parking-sdk';
import {
  DemoBanner,
  DurationStepper,
  PrimaryButton,
  colors,
  formatClockTime,
  formatDurationSpanish,
  formatEur,
  formatShortDateTime,
  radii,
  spacing,
} from '@aparcao/ui';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { ModalKind, PendingRechargeOrder } from '../useParkingController';

export type ActionModalsProps = {
  activeModal: ModalKind;
  showDemoBanner: boolean;
  activeSession: ParkingSession | null;
  modalLoading: boolean;
  modalError: string | null;
  modalNotice: string | null;
  isSubmitting: boolean;
  showBalance: boolean;
  balance: Money | null;
  extendSteps: readonly TimeStepOption[];
  extendStepIndex: number;
  onStepExtend: (delta: -1 | 1) => void;
  onRefreshExtendOptions: () => void;
  onConfirmExtend: () => void;
  preparedStop: PreparedOperation | null;
  onRefreshStopPreview: () => void;
  onConfirmStop: () => void;
  pendingRechargeOrder: PendingRechargeOrder | null;
  onInitiateRecharge: (amountMinorUnits: number) => void;
  onConfirmSimulatedRecharge: () => void;
  activeReceipt: ParkingReceipt | null;
  onClose: () => void;
};

const RECHARGE_PRESETS = [500, 1000, 2000] as const;

/** Modales operativos: Ampliar, Parar con vista previa de reembolso, Recargar y Recibo. */
export function ActionModals({
  activeModal,
  showDemoBanner,
  activeSession,
  modalLoading,
  modalError,
  modalNotice,
  isSubmitting,
  showBalance,
  balance,
  extendSteps,
  extendStepIndex,
  onStepExtend,
  onRefreshExtendOptions,
  onConfirmExtend,
  preparedStop,
  onRefreshStopPreview,
  onConfirmStop,
  pendingRechargeOrder,
  onInitiateRecharge,
  onConfirmSimulatedRecharge,
  activeReceipt,
  onClose,
}: ActionModalsProps) {
  const isActionModal =
    activeModal === 'extend' ||
    activeModal === 'stop' ||
    activeModal === 'recharge' ||
    activeModal === 'receipt';

  const chosenExtendStep = extendSteps[extendStepIndex] ?? null;
  const extendInsufficient =
    showBalance &&
    balance !== null &&
    chosenExtendStep !== null &&
    balance.minorUnits < chosenExtendStep.cost.minorUnits;

  const modalTitle =
    activeModal === 'extend'
      ? 'Ampliar estacionamiento'
      : activeModal === 'stop'
        ? 'Parar estacionamiento'
        : activeModal === 'recharge'
          ? 'Recargar saldo (simulado)'
          : 'Recibo de operación';

  return (
    <Modal
      visible={isActionModal}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <Pressable
          style={styles.backdropDismiss}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Cerrar ventana"
        />

        <View style={styles.card}>
          <View style={styles.header}>
            <Text style={styles.title} accessibilityRole="header">
              {modalTitle}
            </Text>
            <Pressable
              onPress={onClose}
              style={styles.closeBtn}
              accessibilityRole="button"
              accessibilityLabel="Cerrar"
              hitSlop={8}
            >
              <Text style={styles.closeText}>Cerrar</Text>
            </Pressable>
          </View>

          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.body}
            bounces={false}
          >
            {showDemoBanner ? <DemoBanner compact /> : null}

            {modalLoading ? (
              <View style={styles.centerBox}>
                <ActivityIndicator size="large" color={colors.primary} />
                <Text style={styles.mutedText}>Consultando proveedor…</Text>
              </View>
            ) : null}

            {modalNotice !== null ? (
              <View style={styles.noticeBox} accessibilityRole="alert">
                <Text style={styles.noticeText}>{modalNotice}</Text>
              </View>
            ) : null}

            {modalError !== null ? (
              <View style={styles.errorBox} accessibilityRole="alert">
                <Text style={styles.errorText}>{modalError}</Text>
              </View>
            ) : null}

            {/* Modal Ampliar */}
            {activeModal === 'extend' && !modalLoading ? (
              chosenExtendStep !== null ? (
                <View style={styles.section}>
                  {activeSession?.confirmedEndAt !== undefined ? (
                    <Text style={styles.infoText}>
                      Hora fin actual: {formatClockTime(activeSession.confirmedEndAt)}
                    </Text>
                  ) : null}

                  <DurationStepper
                    label="Tiempo adicional"
                    durationLabel={formatDurationSpanish(
                      chosenExtendStep.durationSeconds,
                    )}
                    priceLabel={formatEur(chosenExtendStep.cost.minorUnits)}
                    subtitle={`Nueva hora fin: ${formatClockTime(chosenExtendStep.endAt)}`}
                    canDecrement={extendStepIndex > 0}
                    canIncrement={extendStepIndex < extendSteps.length - 1}
                    onDecrement={() => onStepExtend(-1)}
                    onIncrement={() => onStepExtend(1)}
                    disabled={isSubmitting}
                  />

                  {showBalance && balance !== null ? (
                    <View style={styles.summaryRow}>
                      <Text style={styles.summaryLabel}>Saldo disponible</Text>
                      <Text
                        style={[
                          styles.summaryValue,
                          extendInsufficient && styles.dangerValue,
                        ]}
                      >
                        {formatEur(balance.minorUnits)}
                        {extendInsufficient ? ' (Insuficiente)' : ''}
                      </Text>
                    </View>
                  ) : null}

                  <View style={styles.buttonStack}>
                    <PrimaryButton
                      label={`Confirmar ampliación · ${formatEur(chosenExtendStep.cost.minorUnits)}`}
                      onPress={onConfirmExtend}
                      disabled={isSubmitting || extendInsufficient}
                      loading={isSubmitting}
                    />
                    {modalError !== null ? (
                      <PrimaryButton
                        label="Actualizar tramos"
                        variant="secondary"
                        onPress={onRefreshExtendOptions}
                        disabled={isSubmitting}
                      />
                    ) : null}
                    <PrimaryButton
                      label="Cancelar"
                      variant="secondary"
                      onPress={onClose}
                      disabled={isSubmitting}
                    />
                  </View>
                </View>
              ) : (
                <View style={styles.buttonStack}>
                  <PrimaryButton
                    label="Actualizar tramos"
                    variant="secondary"
                    onPress={onRefreshExtendOptions}
                    disabled={isSubmitting}
                  />
                  <PrimaryButton
                    label="Cancelar"
                    variant="secondary"
                    onPress={onClose}
                    disabled={isSubmitting}
                  />
                </View>
              )
            ) : null}

            {/* Modal Parar (STOP_PREVIEW con reembolso) */}
            {activeModal === 'stop' && !modalLoading ? (
              <View style={styles.section}>
                {preparedStop?.quote !== undefined ? (
                  <View style={styles.summaryCard}>
                    {preparedStop.accumulated !== undefined ? (
                      <View style={styles.summaryRow}>
                        <Text style={styles.summaryLabel}>
                          Tiempo consumido
                        </Text>
                        <Text style={styles.summaryValue}>
                          {formatDurationSpanish(
                            preparedStop.accumulated.durationSeconds,
                          )}
                        </Text>
                      </View>
                    ) : null}

                    <View style={styles.summaryRow}>
                      <Text style={styles.summaryLabel}>Importe abonado</Text>
                      <Text style={styles.summaryValue}>
                        {formatEur(preparedStop.quote.base.minorUnits)}
                      </Text>
                    </View>

                    <View style={styles.summaryRow}>
                      <Text style={styles.summaryLabel}>
                        Coste final estimado
                      </Text>
                      <Text style={styles.summaryValue}>
                        {formatEur(preparedStop.quote.total.minorUnits)}
                      </Text>
                    </View>

                    <View
                      style={[
                        styles.refundBanner,
                        (preparedStop.quote.refund?.minorUnits ?? 0) > 0
                          ? styles.refundBannerPositive
                          : styles.refundBannerZero,
                      ]}
                    >
                      <Text style={styles.refundLabel}>Reembolso estimado</Text>
                      <Text style={styles.refundAmount}>
                        {formatEur(preparedStop.quote.refund?.minorUnits ?? 0)}
                      </Text>
                    </View>
                  </View>
                ) : (
                  <Text style={styles.infoText}>
                    ¿Confirmas la parada del estacionamiento activo? Se cerrará
                    la sesión en el proveedor.
                  </Text>
                )}

                <View style={styles.buttonStack}>
                  {modalError !== null ? (
                    <PrimaryButton
                      label="Actualizar vista previa"
                      variant="secondary"
                      onPress={onRefreshStopPreview}
                      disabled={isSubmitting}
                    />
                  ) : null}
                  <PrimaryButton
                    label="Confirmar parada"
                    variant="danger"
                    onPress={onConfirmStop}
                    disabled={isSubmitting || modalError !== null}
                    loading={isSubmitting}
                  />
                  <PrimaryButton
                    label="Seguir aparcado"
                    variant="secondary"
                    onPress={onClose}
                    disabled={isSubmitting}
                  />
                </View>
              </View>
            ) : null}

            {/* Modal Recarga */}
            {activeModal === 'recharge' && !modalLoading ? (
              <View style={styles.section}>
                {showBalance && balance !== null ? (
                  <View style={styles.summaryRow}>
                    <Text style={styles.summaryLabel}>Saldo actual</Text>
                    <Text style={styles.summaryValue}>
                      {formatEur(balance.minorUnits)}
                    </Text>
                  </View>
                ) : null}

                {pendingRechargeOrder === null ? (
                  <>
                    <Text style={styles.infoText}>
                      Selecciona un importe para generar una orden de recarga
                      simulada (sin cargo bancario real).
                    </Text>
                    <View style={styles.presetRow}>
                      {RECHARGE_PRESETS.map((amount) => (
                        <View key={amount} style={styles.presetItem}>
                          <PrimaryButton
                            label={formatEur(amount)}
                            variant="secondary"
                            onPress={() => onInitiateRecharge(amount)}
                            disabled={isSubmitting}
                          />
                        </View>
                      ))}
                    </View>
                  </>
                ) : (
                  <>
                    <View style={styles.summaryCard}>
                      <Text style={styles.orderTitle}>
                        Orden Redsys simulada lista
                      </Text>
                      <View style={styles.summaryRow}>
                        <Text style={styles.summaryLabel}>Pedido</Text>
                        <Text style={styles.summaryValue}>
                          {pendingRechargeOrder.orderRef}
                        </Text>
                      </View>
                      <View style={styles.summaryRow}>
                        <Text style={styles.summaryLabel}>Pasarela</Text>
                        <Text style={styles.summaryValue}>
                          {pendingRechargeOrder.allowedHost}
                        </Text>
                      </View>
                      <View style={styles.summaryRow}>
                        <Text style={styles.summaryLabel}>Importe</Text>
                        <Text style={styles.summaryValue}>
                          {formatEur(pendingRechargeOrder.amountMinorUnits)}
                        </Text>
                      </View>
                    </View>
                    <PrimaryButton
                      label={`Confirmar recarga de ${formatEur(pendingRechargeOrder.amountMinorUnits)}`}
                      onPress={onConfirmSimulatedRecharge}
                      loading={isSubmitting}
                      disabled={isSubmitting}
                    />
                  </>
                )}
              </View>
            ) : null}

            {/* Modal Recibo */}
            {activeModal === 'receipt' &&
            !modalLoading &&
            activeReceipt !== null ? (
              <View style={styles.section}>
                <View style={styles.summaryCard}>
                  <Text style={styles.orderTitle}>
                    {activeReceipt.providerName ?? 'Aparcao Demo'}
                  </Text>
                  <View style={styles.summaryRow}>
                    <Text style={styles.summaryLabel}>Recibo</Text>
                    <Text style={styles.summaryValue}>
                      {activeReceipt.receiptId}
                    </Text>
                  </View>
                  <View style={styles.summaryRow}>
                    <Text style={styles.summaryLabel}>Referencia</Text>
                    <Text style={styles.summaryValue}>
                      {activeReceipt.providerReference}
                    </Text>
                  </View>
                  <View style={styles.summaryRow}>
                    <Text style={styles.summaryLabel}>Emitido</Text>
                    <Text style={styles.summaryValue}>
                      {formatShortDateTime(activeReceipt.issuedAt)}
                    </Text>
                  </View>

                  <View style={styles.divider} />

                  {activeReceipt.items.map((item, idx) => (
                    <View key={`${item.label}-${idx}`} style={styles.summaryRow}>
                      <Text style={styles.itemLabel}>{item.label}</Text>
                      <Text style={styles.summaryValue}>
                        {formatEur(item.amount.minorUnits)}
                      </Text>
                    </View>
                  ))}

                  <View style={styles.divider} />

                  <View style={styles.summaryRow}>
                    <Text style={styles.totalLabel}>Total</Text>
                    <Text style={styles.totalValue}>
                      {formatEur(activeReceipt.total.minorUnits)}
                    </Text>
                  </View>
                </View>

                <PrimaryButton
                  label="Entendido"
                  variant="secondary"
                  onPress={onClose}
                />
              </View>
            ) : null}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: 'flex-end',
  },
  backdropDismiss: {
    flex: 1,
  },
  card: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: radii.xl,
    borderTopRightRadius: radii.xl,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    paddingBottom: spacing.xl,
    maxHeight: '82%',
  },
  header: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.md,
    gap: spacing.sm,
  },
  title: {
    fontSize: 18,
    fontWeight: '700',
    color: colors.textPrimary,
    flex: 1,
    minWidth: 160,
  },
  closeBtn: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    borderRadius: radii.pill,
    backgroundColor: colors.surfaceMuted,
  },
  closeText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  scroll: {
    flexGrow: 0,
  },
  body: {
    gap: spacing.md,
  },
  centerBox: {
    alignItems: 'center',
    paddingVertical: spacing.xl,
    gap: spacing.sm,
  },
  mutedText: {
    fontSize: 13,
    color: colors.textMuted,
  },
  noticeBox: {
    backgroundColor: colors.warningBg,
    borderWidth: 1,
    borderColor: colors.warningBorder,
    borderRadius: radii.md,
    padding: spacing.md,
  },
  noticeText: {
    fontSize: 13,
    color: colors.warningText,
    fontWeight: '500',
  },
  errorBox: {
    backgroundColor: colors.dangerSoft,
    borderRadius: radii.md,
    padding: spacing.md,
  },
  errorText: {
    fontSize: 13,
    color: colors.dangerText,
  },
  section: {
    gap: spacing.md,
  },
  infoText: {
    fontSize: 13,
    color: colors.textSecondary,
    lineHeight: 19,
  },
  summaryCard: {
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.md,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
  },
  orderTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  summaryRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  summaryLabel: {
    fontSize: 13,
    color: colors.textSecondary,
    flexShrink: 1,
  },
  summaryValue: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textPrimary,
    flexShrink: 1,
    textAlign: 'right',
  },
  dangerValue: {
    color: colors.dangerText,
  },
  refundBanner: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    padding: spacing.sm + 2,
    borderRadius: radii.sm,
    marginTop: spacing.xs,
  },
  refundBannerPositive: {
    backgroundColor: colors.successSoft,
  },
  refundBannerZero: {
    backgroundColor: colors.surface,
  },
  refundLabel: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  refundAmount: {
    fontSize: 16,
    fontWeight: '800',
    color: colors.successText,
  },
  presetRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  presetItem: {
    flexGrow: 1,
    minWidth: 96,
  },
  buttonStack: {
    gap: spacing.sm,
  },
  divider: {
    height: 1,
    backgroundColor: colors.border,
    marginVertical: spacing.xs,
  },
  itemLabel: {
    fontSize: 13,
    color: colors.textPrimary,
    flex: 1,
  },
  totalLabel: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  totalValue: {
    fontSize: 17,
    fontWeight: '800',
    color: colors.primaryText,
  },
});
