import {
  SDK_VERSION,
  normalizePlate,
  type HistoryEntry,
  type ParkingNotice,
  type ParkingSession,
  type PreparedOperation,
  type ProviderDescriptor,
  type RuntimeEnvironment,
  type VehicleRef,
} from '@aparcao/parking-sdk';
import {
  DemoBanner,
  PrimaryButton,
  colors,
  formatEur,
  formatPlateDisplay,
  formatShortDateTime,
  radii,
  spacing,
} from '@aparcao/ui';
import { useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { DemoStorageBackend } from '../../../runtime/demo-runtime';
import {
  ZARAGOZA_CATALOG_ATTRIBUTION,
  formatOperationTypeSpanish,
  formatPaymentStatusSpanish,
  formatSessionStatusSpanish,
  type ProviderUiCapabilities,
} from '../parking-model';
import type { ModalKind } from '../useParkingController';

export type DrawerModalsProps = {
  activeModal: ModalKind;
  showDemoBanner: boolean;
  cityName: string;
  environment: RuntimeEnvironment;
  storageBackend: DemoStorageBackend | null;
  descriptor: ProviderDescriptor | null;
  capabilities: ProviderUiCapabilities;
  vehicles: readonly VehicleRef[];
  selectedVehicle: VehicleRef;
  activeSession: ParkingSession | null;
  historyEntries: readonly HistoryEntry[];
  notices: readonly ParkingNotice[];
  selectedNoticeForCancel: ParkingNotice | null;
  preparedCancelNotice: PreparedOperation | null;
  pendingOperationsCount: number;
  startupRecoveryCount: number;
  modalLoading: boolean;
  modalError: string | null;
  isSubmitting: boolean;
  onOpenVehicles: () => void;
  onOpenHistory: () => void;
  onOpenNotices: () => void;
  onOpenRecharge: () => void;
  onOpenSettings: () => void;
  onSelectVehicle: (vehicle: VehicleRef) => Promise<void>;
  onAddVehicle: (plate: string) => Promise<string | null>;
  onRemoveVehicle: (plate: string) => Promise<void>;
  onOpenReceipt: (providerRef: string) => void;
  onPreviewCancelNotice: (notice: ParkingNotice) => void;
  onClearCancelNoticePreview: () => void;
  onConfirmCancelNotice: () => void;
  onReconcilePending: () => void;
  onClose: () => void;
};

/** Modales secundarios: Menú, Ciudad, Vehículos, Historial, Denuncias/Multas y Ajustes demo. */
export function DrawerModals({
  activeModal,
  showDemoBanner,
  cityName,
  environment,
  storageBackend,
  descriptor,
  capabilities,
  vehicles,
  selectedVehicle,
  activeSession,
  historyEntries,
  notices,
  selectedNoticeForCancel,
  preparedCancelNotice,
  pendingOperationsCount,
  startupRecoveryCount,
  modalLoading,
  modalError,
  isSubmitting,
  onOpenVehicles,
  onOpenHistory,
  onOpenNotices,
  onOpenRecharge,
  onOpenSettings,
  onSelectVehicle,
  onAddVehicle,
  onRemoveVehicle,
  onOpenReceipt,
  onPreviewCancelNotice,
  onClearCancelNoticePreview,
  onConfirmCancelNotice,
  onReconcilePending,
  onClose,
}: DrawerModalsProps) {
  const [plateDraft, setPlateDraft] = useState('');
  const [plateError, setPlateError] = useState<string | null>(null);

  const isDrawerModal =
    activeModal === 'menu' ||
    activeModal === 'city' ||
    activeModal === 'vehicles' ||
    activeModal === 'history' ||
    activeModal === 'notices' ||
    activeModal === 'settings';

  const modalTitle =
    activeModal === 'menu'
      ? 'Menú de Aparcao'
      : activeModal === 'city'
        ? 'Ciudad y catálogo'
        : activeModal === 'vehicles'
          ? 'Mis vehículos'
          : activeModal === 'history'
            ? 'Historial y recibos'
            : activeModal === 'notices'
              ? 'Denuncias y multas'
              : 'Ajustes y entorno demo';

  const handleAddVehicle = async () => {
    setPlateError(null);
    const err = await onAddVehicle(plateDraft);
    if (err !== null) {
      setPlateError(err);
      return;
    }
    setPlateDraft('');
  };

  return (
    <Modal
      visible={isDrawerModal}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        style={styles.backdrop}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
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
            keyboardShouldPersistTaps="handled"
          >
            {showDemoBanner ? <DemoBanner compact /> : null}

            {modalLoading ? (
              <View style={styles.centerBox}>
                <ActivityIndicator size="large" color={colors.primary} />
                <Text style={styles.mutedText}>Cargando…</Text>
              </View>
            ) : null}

            {modalError !== null ? (
              <View style={styles.errorBox} accessibilityRole="alert">
                <Text style={styles.errorText}>{modalError}</Text>
              </View>
            ) : null}

            {/* Menú principal */}
            {activeModal === 'menu' ? (
              <View style={styles.menuList}>
                <MenuOption
                  title="Vehículos"
                  subtitle={`Matrícula activa: ${formatPlateDisplay(selectedVehicle.plate)}`}
                  onPress={onOpenVehicles}
                />
                {capabilities.showHistory ? (
                  <MenuOption
                    title="Historial y recibos"
                    subtitle="Operaciones y justificantes de la sesión demo"
                    onPress={onOpenHistory}
                  />
                ) : null}
                {capabilities.showNotices ? (
                  <MenuOption
                    title="Denuncias / Multas"
                    subtitle="Consultar avisos simulados del vehículo"
                    onPress={onOpenNotices}
                  />
                ) : null}
                {capabilities.canRecharge ? (
                  <MenuOption
                    title="Recargar saldo simulado"
                    subtitle="Simulación de pasarela Redsys sin cargo real"
                    onPress={onOpenRecharge}
                  />
                ) : null}
                <MenuOption
                  title="Entorno demo y ajustes"
                  subtitle={`Modo invitado local · SQLite · SDK v${SDK_VERSION}`}
                  onPress={onOpenSettings}
                />
              </View>
            ) : null}

            {/* Selector de ciudad */}
            {activeModal === 'city' ? (
              <View style={styles.section}>
                <View style={styles.infoCard}>
                  <Text style={styles.cardTitle}>{cityName} (Activo)</Text>
                  <Text style={styles.cardText}>
                    Entorno demo local sin conexión usando el adaptador{' '}
                    {descriptor?.providerId ?? 'sandbox-ops'} y el catálogo
                    cartográfico de Zaragoza.
                  </Text>
                  <Text style={styles.cardMeta}>{ZARAGOZA_CATALOG_ATTRIBUTION}</Text>
                </View>

                <View style={styles.infoCardMuted}>
                  <Text style={styles.cardTitle}>Otras ciudades</Text>
                  <Text style={styles.cardText}>
                    Madrid, Barcelona y el proveedor real de Zaragoza se
                    incorporarán mediante adaptadores independientes en fases
                    posteriores.
                  </Text>
                </View>
              </View>
            ) : null}

            {/* Vehículos */}
            {activeModal === 'vehicles' ? (
              <View style={styles.section}>
                <Text style={styles.cardText}>
                  Los vehículos se guardan localmente en modo invitado. Pulsa
                  para seleccionar la matrícula activa.
                </Text>

                {vehicles.map((vehicle) => {
                  const isSelected =
                    normalizePlate(vehicle.plate) ===
                    normalizePlate(selectedVehicle.plate);
                  const isActiveSessionPlate =
                    activeSession !== null &&
                    normalizePlate(activeSession.vehicle.plate) ===
                      normalizePlate(vehicle.plate);

                  return (
                    <View
                      key={`${vehicle.country}:${vehicle.plate}`}
                      style={[
                        styles.vehicleRow,
                        isSelected && styles.vehicleRowSelected,
                      ]}
                    >
                      <Pressable
                        onPress={() => void onSelectVehicle(vehicle)}
                        style={styles.vehicleSelectArea}
                        accessibilityRole="button"
                        accessibilityLabel={`Seleccionar matrícula ${formatPlateDisplay(vehicle.plate)}`}
                        accessibilityState={{ selected: isSelected }}
                      >
                        <Text style={styles.vehiclePlate}>
                          {formatPlateDisplay(vehicle.plate)}
                        </Text>
                        <Text style={styles.vehicleMeta}>
                          {vehicle.country}
                          {isSelected ? ' · Seleccionada' : ''}
                          {isActiveSessionPlate ? ' · Ticket activo' : ''}
                        </Text>
                      </Pressable>

                      {vehicles.length > 1 && !isActiveSessionPlate ? (
                        <Pressable
                          onPress={() => void onRemoveVehicle(vehicle.plate)}
                          style={styles.removeBtn}
                          accessibilityRole="button"
                          accessibilityLabel={`Eliminar matrícula ${formatPlateDisplay(vehicle.plate)}`}
                          hitSlop={6}
                        >
                          <Text style={styles.removeBtnText}>Quitar</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  );
                })}

                <View style={styles.addPlateBox}>
                  <Text style={styles.inputLabel}>Añadir matrícula</Text>
                  <View style={styles.inputRow}>
                    <TextInput
                      value={plateDraft}
                      onChangeText={(value) => {
                        setPlateDraft(value);
                        if (plateError !== null) {
                          setPlateError(null);
                        }
                      }}
                      placeholder="Ej. 5678 DEF"
                      placeholderTextColor={colors.textMuted}
                      autoCapitalize="characters"
                      autoCorrect={false}
                      style={styles.plateInput}
                      accessibilityLabel="Nueva matrícula"
                    />
                    <Pressable
                      onPress={() => void handleAddVehicle()}
                      style={styles.addBtn}
                      accessibilityRole="button"
                      accessibilityLabel="Guardar matrícula"
                    >
                      <Text style={styles.addBtnText}>Añadir</Text>
                    </Pressable>
                  </View>
                  {plateError !== null ? (
                    <Text style={styles.inputError}>{plateError}</Text>
                  ) : null}
                </View>
              </View>
            ) : null}

            {/* Historial y recibos */}
            {activeModal === 'history' && !modalLoading ? (
              <View style={styles.section}>
                {historyEntries.length === 0 ? (
                  <View style={styles.infoCardMuted}>
                    <Text style={styles.cardText}>
                      Aún no hay operaciones registradas en esta sesión demo.
                    </Text>
                  </View>
                ) : (
                  historyEntries.map((entry) => (
                    <View key={entry.id} style={styles.infoCard}>
                      <View style={styles.rowBetween}>
                        <Text style={styles.cardTitle}>
                          {formatOperationTypeSpanish(entry.operationType)}
                        </Text>
                        <Text style={styles.amountBadge}>
                          {formatEur(entry.amount.minorUnits)}
                        </Text>
                      </View>
                      <Text style={styles.cardText}>
                        {formatPlateDisplay(entry.vehicle.plate)}
                        {entry.zoneRef !== undefined ? ` · ${entry.zoneRef}` : ''}
                      </Text>
                      <Text style={styles.cardMeta}>
                        {formatSessionStatusSpanish(entry.status)} ·{' '}
                        {formatPaymentStatusSpanish(entry.paymentStatus)}
                        {entry.startedAt !== undefined
                          ? ` · ${formatShortDateTime(entry.startedAt)}`
                          : ''}
                      </Text>
                      {capabilities.canViewReceipt &&
                      entry.providerRef !== undefined &&
                      entry.operationType !== 'recharge' ? (
                        <Pressable
                          onPress={() => onOpenReceipt(entry.providerRef!)}
                          style={styles.inlineButton}
                          accessibilityRole="button"
                          hitSlop={6}
                        >
                          <Text style={styles.inlineButtonText}>
                            Consultar recibo
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ))
                )}
              </View>
            ) : null}

            {/* Denuncias / Multas */}
            {activeModal === 'notices' && !modalLoading ? (
              <View style={styles.section}>
                {selectedNoticeForCancel !== null &&
                preparedCancelNotice !== null ? (
                  <View style={styles.infoCard}>
                    <Text style={styles.cardTitle}>
                      Confirmar anulación de denuncia
                    </Text>
                    <Text style={styles.cardText}>
                      Referencia: {selectedNoticeForCancel.noticeRef}
                    </Text>
                    <Text style={styles.cardText}>
                      Importe a descontar:{' '}
                      {formatEur(
                        preparedCancelNotice.quote?.total.minorUnits ??
                          selectedNoticeForCancel.amount.minorUnits,
                      )}
                    </Text>
                    <View style={styles.buttonStack}>
                      <PrimaryButton
                        label="Confirmar anulación simulada"
                        onPress={onConfirmCancelNotice}
                        loading={isSubmitting}
                        disabled={isSubmitting}
                      />
                      <PrimaryButton
                        label="Volver al listado"
                        variant="secondary"
                        onPress={onClearCancelNoticePreview}
                        disabled={isSubmitting}
                      />
                    </View>
                  </View>
                ) : notices.length === 0 ? (
                  <View style={styles.infoCardMuted}>
                    <Text style={styles.cardText}>
                      No hay denuncias pendientes para{' '}
                      {formatPlateDisplay(selectedVehicle.plate)}.
                    </Text>
                  </View>
                ) : (
                  notices.map((notice) => (
                    <View key={notice.noticeRef} style={styles.infoCard}>
                      <View style={styles.rowBetween}>
                        <Text style={styles.cardTitle}>{notice.noticeRef}</Text>
                        <Text style={styles.amountBadge}>
                          {formatEur(notice.amount.minorUnits)}
                        </Text>
                      </View>
                      <Text style={styles.cardText}>
                        {notice.reason ?? 'Aviso de estacionamiento'}
                      </Text>
                      <Text style={styles.cardMeta}>
                        {notice.zoneRef !== undefined ? `${notice.zoneRef} · ` : ''}
                        Emitida: {formatShortDateTime(notice.issuedAt)}
                      </Text>
                      {notice.cancellable && capabilities.canCancelNotice ? (
                        <PrimaryButton
                          label={`Anular denuncia · ${formatEur(notice.amount.minorUnits)}`}
                          variant="secondary"
                          onPress={() => onPreviewCancelNotice(notice)}
                          disabled={isSubmitting}
                        />
                      ) : (
                        <Text style={styles.nonCancellableText}>
                          No anulable desde la app
                        </Text>
                      )}
                    </View>
                  ))
                )}
              </View>
            ) : null}

            {/* Ajustes y entorno demo */}
            {activeModal === 'settings' ? (
              <View style={styles.section}>
                <View style={styles.infoCard}>
                  <Text style={styles.cardTitle}>Modo invitado y simulación</Text>
                  <Text style={styles.cardText}>
                    Estás ejecutando Aparcao sin servidor externo ni cuenta
                    remota. Todos los importes, saldos, tickets y denuncias son
                    ficticios.
                  </Text>
                </View>

                <View style={styles.infoCardMuted}>
                  <SettingLine label="Entorno" value={environment} />
                  <SettingLine
                    label="Proveedor"
                    value={descriptor?.providerId ?? 'No disponible'}
                  />
                  <SettingLine
                    label="Modo integración"
                    value={descriptor?.mode ?? 'sandbox'}
                  />
                  <SettingLine label="Versión SDK" value={`v${SDK_VERSION}`} />
                  <SettingLine
                    label="Persistencia"
                    value={
                      storageBackend === 'expo-sqlite'
                        ? 'SQLite local (expo-sqlite)'
                        : 'Memoria (Web preview)'
                    }
                  />
                  <SettingLine
                    label="Recuperaciones al arranque"
                    value={String(startupRecoveryCount)}
                  />
                  <SettingLine
                    label="Operaciones pendientes"
                    value={String(pendingOperationsCount)}
                  />
                  <SettingLine
                    label="Capacidades activas"
                    value={
                      descriptor !== null
                        ? Object.keys(descriptor.capabilities).join(', ')
                        : '--'
                    }
                  />
                </View>

                {capabilities.canLookupOperations ? (
                  <PrimaryButton
                    label="Comprobar operaciones pendientes"
                    variant="secondary"
                    onPress={onReconcilePending}
                    loading={modalLoading}
                    disabled={modalLoading}
                  />
                ) : null}
              </View>
            ) : null}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

function MenuOption({
  title,
  subtitle,
  onPress,
}: {
  title: string;
  subtitle: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.menuItem, pressed && styles.pressed]}
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${subtitle}`}
    >
      <View style={styles.menuItemText}>
        <Text style={styles.menuItemTitle}>{title}</Text>
        <Text style={styles.menuItemSubtitle}>{subtitle}</Text>
      </View>
      <Text style={styles.menuChevron}>›</Text>
    </Pressable>
  );
}

function SettingLine({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.settingLine}>
      <Text style={styles.settingLabel}>{label}</Text>
      <Text style={styles.settingValue}>{value}</Text>
    </View>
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
    maxHeight: '84%',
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
  errorBox: {
    backgroundColor: colors.dangerSoft,
    borderRadius: radii.md,
    padding: spacing.md,
  },
  errorText: {
    fontSize: 13,
    color: colors.dangerText,
  },
  menuList: {
    gap: spacing.sm,
  },
  menuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.sm,
  },
  menuItemText: {
    flex: 1,
    gap: 2,
  },
  menuItemTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  menuItemSubtitle: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  menuChevron: {
    fontSize: 22,
    color: colors.textMuted,
    fontWeight: '600',
  },
  section: {
    gap: spacing.md,
  },
  infoCard: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.xs + 2,
  },
  infoCardMuted: {
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.xs + 2,
  },
  cardTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.textPrimary,
    flexShrink: 1,
  },
  cardText: {
    fontSize: 13,
    color: colors.textSecondary,
    lineHeight: 18,
  },
  cardMeta: {
    fontSize: 12,
    color: colors.textMuted,
  },
  rowBetween: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  amountBadge: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.primaryText,
    backgroundColor: colors.primarySoft,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radii.pill,
  },
  vehicleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceMuted,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    gap: spacing.sm,
  },
  vehicleRowSelected: {
    borderColor: colors.primary,
    backgroundColor: colors.primarySoft,
  },
  vehicleSelectArea: {
    flex: 1,
    gap: 2,
  },
  vehiclePlate: {
    fontSize: 16,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  vehicleMeta: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  removeBtn: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 6,
    borderRadius: radii.pill,
    backgroundColor: colors.surface,
  },
  removeBtnText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.dangerText,
  },
  addPlateBox: {
    gap: spacing.xs + 2,
    paddingTop: spacing.xs,
  },
  inputLabel: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  inputRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  plateInput: {
    flex: 1,
    minHeight: 44,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
    paddingHorizontal: spacing.md,
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  addBtn: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    backgroundColor: colors.primary,
  },
  addBtnText: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.surface,
  },
  inputError: {
    fontSize: 12,
    color: colors.dangerText,
  },
  inlineButton: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    alignSelf: 'flex-start',
    paddingVertical: 6,
  },
  inlineButtonText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.primaryText,
  },
  buttonStack: {
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  nonCancellableText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.warningTitle,
  },
  settingLine: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: spacing.md,
    paddingVertical: 2,
  },
  settingLabel: {
    fontSize: 12,
    color: colors.textMuted,
  },
  settingValue: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textPrimary,
    flex: 1,
    textAlign: 'right',
  },
  pressed: {
    opacity: 0.8,
  },
});
