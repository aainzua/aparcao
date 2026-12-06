import {
  DemoBanner,
  FloatingHeader,
  PrimaryButton,
  colors,
  spacing,
} from '@aparcao/ui';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ActionModals } from '../features/parking/components/ActionModals';
import { ActiveSessionSheet } from '../features/parking/components/ActiveSessionSheet';
import { DemoMapCanvas } from '../features/parking/components/DemoMapCanvas';
import { DrawerModals } from '../features/parking/components/DrawerModals';
import { ParkBottomSheet } from '../features/parking/components/ParkBottomSheet';
import {
  useParkingController,
  type FeedbackBanner,
} from '../features/parking/useParkingController';

export default function HomeScreen() {
  const { state, actions } = useParkingController();

  const handleFeedbackAction = (
    actionKind: NonNullable<FeedbackBanner['actionKind']>,
  ) => {
    switch (actionKind) {
      case 'open-recharge':
        actions.openRechargeModal();
        break;
      case 'reconcile':
        void actions.reconcilePendingOperations();
        break;
      case 'refresh-quote':
        void actions.refreshStartOptions();
        break;
    }
  };

  if (state.bootStatus === 'loading') {
    return (
      <SafeAreaView style={styles.stateContainer} edges={['top', 'bottom']}>
        {state.showDemoBanner ? (
          <View style={styles.stateBannerWrapper}>
            <DemoBanner compact />
          </View>
        ) : null}
        <ActivityIndicator size="large" color={colors.primary} />
        <Text style={styles.stateTitle}>Iniciando Aparcao…</Text>
        <Text style={styles.stateSubtitle}>
          Preparando mapa local de Zaragoza y almacenamiento SQLite.
        </Text>
      </SafeAreaView>
    );
  }

  if (state.bootStatus === 'error') {
    return (
      <SafeAreaView style={styles.stateContainer} edges={['top', 'bottom']}>
        {state.showDemoBanner ? (
          <View style={styles.stateBannerWrapper}>
            <DemoBanner compact />
          </View>
        ) : null}
        <Text style={styles.stateTitle}>No se pudo iniciar la app demo</Text>
        <Text style={styles.stateSubtitle}>
          {state.bootError ?? 'Error inesperado durante la inicialización.'}
        </Text>
        <View style={styles.retryWrapper}>
          <PrimaryButton
            label="Reintentar"
            onPress={() => void actions.retryBootstrap()}
          />
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
      {/* Superficie principal de mapa + cabecera flotante + banner demo (desplazable en pantallas compactas) */}
      <ScrollView
        style={styles.mapScroll}
        contentContainerStyle={styles.mapScrollContent}
        bounces={false}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.topOverlay} pointerEvents="box-none">
          <FloatingHeader
            cityName={state.cityName}
            onPressCity={actions.openCityModal}
            onPressMenu={actions.openMenuModal}
            hasBadge={
              state.capabilities.canLookupOperations &&
              state.pendingOperationsCount > 0
            }
          />
          {state.showDemoBanner ? <DemoBanner compact /> : null}
        </View>

        <DemoMapCanvas
          zones={state.zones}
          segments={state.segments}
          meters={state.meters}
          gpsCoordinates={state.gpsCoordinates}
          gpsLabel={state.gpsLabel}
          selectedZoneCode={state.selectedZoneCode}
          showFreeSpacesCapability={state.capabilities.showFreeSpaces}
          freeSpacesEnabled={state.freeSpacesEnabled}
          freeSpacesLoading={state.freeSpacesLoading}
          freeSpaces={state.freeSpaces}
          selectedSpaceId={state.selectedSpaceId}
          onSelectZone={actions.selectZoneFromMap}
          onSelectFreeSpace={actions.selectFreeSpace}
          onToggleFreeSpaces={actions.toggleFreeSpaces}
          onPressGps={actions.pressGpsButton}
        />
      </ScrollView>

      {/* Bottom Sheet contextual: Modo Sesión Activa o Modo Aparcar */}
      <View style={styles.sheetAnchor}>
        {state.activeSession !== null ? (
          <ActiveSessionSheet
            session={state.activeSession}
            zones={state.zones}
            isLocalFallback={state.activeSessionIsLocalFallback}
            nowMs={state.nowMs}
            canExtend={state.capabilities.canExtend}
            canStop={state.capabilities.canStop}
            canViewReceipt={state.capabilities.canViewReceipt}
            isSubmitting={state.isSubmittingMutation}
            feedback={state.feedback}
            onFeedbackAction={handleFeedbackAction}
            onDismissFeedback={actions.dismissFeedback}
            onOpenExtend={() => void actions.openExtendModal()}
            onOpenStop={() => void actions.openStopModal()}
            onOpenReceipt={() => {
              const ref =
                state.activeSession?.providerTicketRef ??
                state.activeSession?.id;
              if (ref !== undefined) {
                void actions.openReceipt(ref, state.activeSession?.id);
              }
            }}
          />
        ) : (
          <ParkBottomSheet
            selectedZone={state.selectedZone}
            gpsZoneCode={state.gpsZoneCode}
            zoneConfirmedManually={state.zoneConfirmedManually}
            onConfirmZoneManually={actions.confirmSelectedZoneManually}
            selectedVehicle={state.selectedVehicle}
            onOpenVehicles={actions.openVehiclesModal}
            availableTariffs={state.availableTariffs}
            selectedTariffRef={state.selectedTariffRef}
            onSelectTariff={actions.selectTariff}
            timeSteps={state.timeSteps}
            selectedStepIndex={state.selectedStepIndex}
            selectedStep={state.selectedStep}
            onStepDuration={actions.stepDuration}
            showBalance={state.capabilities.showBalance}
            canRecharge={state.capabilities.canRecharge}
            balance={state.balance}
            hasInsufficientBalance={state.hasInsufficientBalance}
            onOpenRecharge={actions.openRechargeModal}
            isPreparing={state.isPreparingStart}
            prepareError={state.prepareError}
            onRetryPrepare={() => void actions.refreshStartOptions()}
            canStart={state.capabilities.canStart}
            isSubmitting={state.isSubmittingMutation}
            feedback={state.feedback}
            onFeedbackAction={handleFeedbackAction}
            onDismissFeedback={actions.dismissFeedback}
            onStartParking={() => void actions.startParking()}
          />
        )}
      </View>

      {/* Modales operativos */}
      <ActionModals
        activeModal={state.activeModal}
        showDemoBanner={state.showDemoBanner}
        activeSession={state.activeSession}
        modalLoading={state.modalLoading}
        modalError={state.modalError}
        modalNotice={state.modalNotice}
        isSubmitting={state.isSubmittingMutation}
        showBalance={state.capabilities.showBalance}
        balance={state.balance}
        extendSteps={state.extendSteps}
        extendStepIndex={state.extendStepIndex}
        onStepExtend={actions.stepExtendDuration}
        onRefreshExtendOptions={() => void actions.refreshExtendOptions()}
        onConfirmExtend={() => void actions.confirmExtend()}
        preparedStop={state.preparedStop}
        onRefreshStopPreview={() => void actions.refreshStopPreview()}
        onConfirmStop={() => void actions.confirmStop()}
        pendingRechargeOrder={state.pendingRechargeOrder}
        onInitiateRecharge={(amount) => void actions.initiateRecharge(amount)}
        onConfirmSimulatedRecharge={() =>
          void actions.confirmSimulatedRecharge()
        }
        activeReceipt={state.activeReceipt}
        onClose={actions.closeModal}
      />

      {/* Navegación secundaria ligera */}
      <DrawerModals
        activeModal={state.activeModal}
        showDemoBanner={state.showDemoBanner}
        cityName={state.cityName}
        environment={state.environment}
        storageBackend={state.storageBackend}
        descriptor={state.descriptor}
        capabilities={state.capabilities}
        vehicles={state.vehicles}
        selectedVehicle={state.selectedVehicle}
        activeSession={state.activeSession}
        historyEntries={state.historyEntries}
        notices={state.notices}
        selectedNoticeForCancel={state.selectedNoticeForCancel}
        preparedCancelNotice={state.preparedCancelNotice}
        pendingOperationsCount={state.pendingOperationsCount}
        startupRecoveryCount={state.startupRecoveryCount}
        modalLoading={state.modalLoading}
        modalError={state.modalError}
        isSubmitting={state.isSubmittingMutation}
        onOpenVehicles={actions.openVehiclesModal}
        onOpenHistory={() => void actions.openHistoryModal()}
        onOpenNotices={() => void actions.openNoticesModal()}
        onOpenRecharge={actions.openRechargeModal}
        onOpenSettings={actions.openSettingsModal}
        onSelectVehicle={actions.selectVehicle}
        onAddVehicle={actions.addVehicle}
        onRemoveVehicle={actions.removeVehicle}
        onOpenReceipt={(providerRef) => void actions.openReceipt(providerRef)}
        onPreviewCancelNotice={(notice) =>
          void actions.openCancelNoticePreview(notice)
        }
        onClearCancelNoticePreview={actions.clearCancelNoticePreview}
        onConfirmCancelNotice={() => void actions.confirmCancelNotice()}
        onReconcilePending={() => void actions.reconcilePendingOperations()}
        onClose={actions.closeModal}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.mapBackdrop,
  },
  mapScroll: {
    flex: 1,
    backgroundColor: colors.mapBackdrop,
  },
  mapScrollContent: {
    flexGrow: 1,
  },
  topOverlay: {
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm + 2,
    paddingBottom: spacing.xs,
    gap: spacing.xs + 2,
    zIndex: 2,
  },
  sheetAnchor: {
    marginTop: 0,
    maxHeight: '50%',
    flexShrink: 1,
  },
  stateContainer: {
    flex: 1,
    backgroundColor: colors.background,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
    gap: spacing.md,
  },
  stateBannerWrapper: {
    width: '100%',
    maxWidth: 420,
    marginBottom: spacing.sm,
  },
  stateTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: colors.textPrimary,
    textAlign: 'center',
  },
  stateSubtitle: {
    fontSize: 14,
    color: colors.textSecondary,
    textAlign: 'center',
    lineHeight: 20,
  },
  retryWrapper: {
    width: '100%',
    maxWidth: 240,
    marginTop: spacing.sm,
  },
});
