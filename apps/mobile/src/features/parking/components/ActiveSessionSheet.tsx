import type { ParkingSession, ParkingZone } from '@aparcao/parking-sdk';
import {
  BottomSheetCard,
  PrimaryButton,
  ZoneBadge,
  colors,
  formatClockTime,
  formatCountdown,
  formatElapsed,
  formatEur,
  formatPlateDisplay,
  radii,
  spacing,
} from '@aparcao/ui';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import {
  formatPaymentStatusSpanish,
  getZoneDisplayParts,
} from '../parking-model';
import type { FeedbackBanner } from '../useParkingController';

export type ActiveSessionSheetProps = {
  session: ParkingSession;
  zones: readonly ParkingZone[];
  isLocalFallback: boolean;
  nowMs: number;
  canExtend: boolean;
  canStop: boolean;
  canViewReceipt: boolean;
  isSubmitting: boolean;
  feedback: FeedbackBanner | null;
  onFeedbackAction: (
    actionKind: NonNullable<FeedbackBanner['actionKind']>,
  ) => void;
  onDismissFeedback: () => void;
  onOpenExtend: () => void;
  onOpenStop: () => void;
  onOpenReceipt: () => void;
};

/** Bottom Sheet en Modo Sesión Activa sustituyendo al formulario de compra. */
export function ActiveSessionSheet({
  session,
  zones,
  isLocalFallback,
  nowMs,
  canExtend,
  canStop,
  canViewReceipt,
  isSubmitting,
  feedback,
  onFeedbackAction,
  onDismissFeedback,
  onOpenExtend,
  onOpenStop,
  onOpenReceipt,
}: ActiveSessionSheetProps) {
  const matchedZone =
    zones.find((zone) => zone.localZoneCode === session.zoneRef) ?? null;
  const zoneTitle =
    matchedZone !== null
      ? getZoneDisplayParts(matchedZone).title
      : (session.zoneLabel ?? `Zona ${session.zoneRef}`);
  const regulationType = matchedZone?.regulationType;

  const isStartStop = session.flow === 'start-stop';
  const startedMs = Date.parse(session.startedAt);
  const confirmedEndMs =
    session.confirmedEndAt !== undefined
      ? Date.parse(session.confirmedEndAt)
      : Number.NaN;

  const elapsedSeconds = Number.isFinite(startedMs)
    ? Math.max(0, Math.floor((nowMs - startedMs) / 1000))
    : 0;

  const remainingSeconds = Number.isFinite(confirmedEndMs)
    ? Math.max(0, Math.ceil((confirmedEndMs - nowMs) / 1000))
    : 0;

  const totalSeconds =
    Number.isFinite(startedMs) && Number.isFinite(confirmedEndMs)
      ? Math.max(1, Math.round((confirmedEndMs - startedMs) / 1000))
      : 1;
  const progressPct = Math.max(
    0,
    Math.min(100, Math.round((remainingSeconds / totalSeconds) * 100)),
  );

  const paidAmount =
    session.settlement?.capturedAmount ?? session.settlement?.authorizedAmount;
  const extensionAllowed =
    canExtend && !isStartStop && session.extensionPermitted !== false;
  const showExtendButton = canExtend && !isStartStop;

  return (
    <BottomSheetCard>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        bounces={false}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.headerRow}>
          <View style={styles.statusGroup}>
            <View style={styles.activePill}>
              <View style={styles.activeDot} />
              <Text style={styles.activePillText}>SESIÓN ACTIVA</Text>
            </View>
            {isLocalFallback ? (
              <View style={styles.localPill}>
                <Text style={styles.localPillText}>Caché local</Text>
              </View>
            ) : null}
          </View>
          <ZoneBadge code={session.zoneRef} regulationType={regulationType} />
        </View>

        <View style={styles.identityRow}>
          <View style={styles.identityText}>
            <Text style={styles.zoneTitle}>{zoneTitle}</Text>
            <Text style={styles.plateText}>
              Matrícula {formatPlateDisplay(session.vehicle.plate)} ·{' '}
              {session.vehicle.country}
            </Text>
          </View>
          {canViewReceipt && session.providerTicketRef !== undefined ? (
            <Pressable
              onPress={onOpenReceipt}
              style={({ pressed }) => [
                styles.receiptButton,
                pressed && styles.pressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel="Ver recibo del ticket activo"
            >
              <Text style={styles.receiptButtonText}>Ver recibo</Text>
            </Pressable>
          ) : null}
        </View>

        {/* Cuenta atrás (prepago) o tiempo transcurrido (start-stop) */}
        <View style={styles.timerCard}>
          <View style={styles.timerTopRow}>
            <View>
              <Text style={styles.timerCaption}>
                {isStartStop ? 'Tiempo transcurrido' : 'Tiempo restante'}
              </Text>
              <Text
                style={styles.timerDigits}
                accessibilityLabel={
                  isStartStop
                    ? `Tiempo transcurrido ${formatElapsed(elapsedSeconds)}`
                    : `Tiempo restante ${formatCountdown(remainingSeconds)}`
                }
              >
                {isStartStop
                  ? formatElapsed(elapsedSeconds)
                  : formatCountdown(remainingSeconds)}
              </Text>
            </View>

            <View style={styles.endTimeCol}>
              <Text style={styles.timerCaption}>
                {isStartStop ? 'Inicio confirmado' : 'Hora fin confirmada'}
              </Text>
              <Text style={styles.endTimeValue}>
                {isStartStop
                  ? formatClockTime(session.startedAt)
                  : session.confirmedEndAt !== undefined
                    ? formatClockTime(session.confirmedEndAt)
                    : '--:--'}
              </Text>
            </View>
          </View>

          {!isStartStop ? (
            <View style={styles.progressTrack}>
              <View
                style={[styles.progressFill, { width: `${progressPct}%` }]}
              />
            </View>
          ) : session.maxEndAt !== undefined ? (
            <Text style={styles.maxEndNote}>
              Límite máximo de zona: {formatClockTime(session.maxEndAt)}
            </Text>
          ) : null}
        </View>

        {/* Estado de pago y reembolso */}
        <View style={styles.metaRow}>
          <Text style={styles.metaText}>
            Pago: {formatPaymentStatusSpanish(session.paymentStatus)}
            {paidAmount !== undefined
              ? ` · ${formatEur(paidAmount.minorUnits)}`
              : ''}
          </Text>
          <Text style={styles.metaRefund}>
            {session.refundable === true
              ? 'Reembolso al parar'
              : session.refundable === false
                ? 'Sin reembolso'
                : ''}
          </Text>
        </View>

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
                    {feedback.actionKind === 'reconcile'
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

        {/* Botonera Ampliar / Parar */}
        <View style={styles.actionsRow}>
          {showExtendButton ? (
            <View style={styles.actionFlex}>
              <PrimaryButton
                label={
                  session.extensionPermitted === false
                    ? 'Máximo alcanzado'
                    : 'Ampliar'
                }
                variant="secondary"
                onPress={onOpenExtend}
                disabled={!extensionAllowed || isSubmitting}
              />
            </View>
          ) : null}

          {canStop ? (
            <View style={styles.actionFlex}>
              <PrimaryButton
                label="Parar"
                variant="danger"
                onPress={onOpenStop}
                disabled={isSubmitting}
              />
            </View>
          ) : null}
        </View>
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
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  statusGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
  },
  activePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: colors.successSoft,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 4,
    borderRadius: radii.pill,
  },
  activeDot: {
    width: 8,
    height: 8,
    borderRadius: radii.pill,
    backgroundColor: colors.success,
  },
  activePillText: {
    fontSize: 11,
    fontWeight: '800',
    color: colors.successText,
    letterSpacing: 0.4,
  },
  localPill: {
    backgroundColor: colors.warningBg,
    borderWidth: 1,
    borderColor: colors.warningBorder,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: radii.pill,
  },
  localPillText: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.warningTitle,
  },
  identityRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  identityText: {
    flex: 1,
    minWidth: 160,
    gap: 2,
  },
  zoneTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  plateText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  receiptButton: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radii.pill,
    backgroundColor: colors.surfaceMuted,
    borderWidth: 1,
    borderColor: colors.border,
  },
  receiptButtonText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.primaryText,
  },
  timerCard: {
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.md,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
  },
  timerTopRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  timerCaption: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.textMuted,
    textTransform: 'uppercase',
  },
  timerDigits: {
    fontSize: 26,
    fontWeight: '800',
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  endTimeCol: {
    alignItems: 'flex-end',
  },
  endTimeValue: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.primaryText,
  },
  progressTrack: {
    height: 6,
    borderRadius: radii.pill,
    backgroundColor: colors.border,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: radii.pill,
    backgroundColor: colors.primary,
  },
  maxEndNote: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  metaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  metaText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  metaRefund: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.successText,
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
  },
  feedbackActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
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
  actionsRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  actionFlex: {
    flex: 1,
  },
  pressed: {
    opacity: 0.8,
  },
});
