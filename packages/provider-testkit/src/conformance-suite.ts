import {
  SdkError,
  assertExternalActionSafe,
  externalActionSchema,
  historyEntrySchema,
  normalizePlate,
  parkingOutcomeSchema,
  parkingReceiptSchema,
  parkingSessionSchema,
  preparedOperationSchema,
  providerDescriptorSchema,
  type ParkingSession,
  type PreparedOperation,
  type TimeStepOption,
  type VehicleRef,
} from '@aparcao/parking-sdk';
import { describe, expect, it } from 'vitest';
import type {
  ProviderConformanceSuiteOptions,
  TestkitHarness,
  TestkitScenarioOptions,
} from './types';

/** Genera una variante sintáctica de matrícula que normaliza al mismo valor canónico. */
export function makePlateVariant(plate: string): string {
  const compacted = normalizePlate(plate);
  const lower = compacted.toLowerCase();
  if (compacted.length >= 2 && compacted.length + 3 <= 20) {
    return ` ${lower.slice(0, -1)}-${lower.slice(-1)} `;
  }
  if (compacted.length + 2 <= 20) {
    return ` ${lower} `;
  }
  return lower !== plate ? lower : compacted;
}

function sameNormalizedVehicle(a: VehicleRef, b: VehicleRef): boolean {
  return (
    normalizePlate(a.plate) === normalizePlate(b.plate) &&
    a.country === b.country
  );
}

function pickSelectedStep(
  prepared: PreparedOperation,
  preferredDurationSeconds?: number | undefined,
): TimeStepOption | undefined {
  if (!prepared.timeSteps || prepared.timeSteps.length === 0) {
    return undefined;
  }
  if (preferredDurationSeconds !== undefined) {
    const matched = prepared.timeSteps.find(
      (step) => step.durationSeconds === preferredDurationSeconds,
    );
    if (matched !== undefined) {
      return matched;
    }
  }
  return prepared.timeSteps[0];
}

function computePreparedCostMinorUnits(
  prepared: PreparedOperation,
  selectedStep?: TimeStepOption | undefined,
): number {
  return selectedStep?.cost.minorUnits ?? prepared.quote?.total.minorUnits ?? 0;
}

async function getVehicleLocalSessions(
  harness: TestkitHarness,
  vehicle: VehicleRef,
  activeOnly = false,
): Promise<ParkingSession[]> {
  const sessions = await harness.client.getLocalSessions(
    activeOnly ? { activeOnly: true } : undefined,
  );
  return sessions.filter(
    (session) =>
      session.cityId === harness.cityId &&
      sameNormalizedVehicle(session.vehicle, vehicle),
  );
}

async function runWithHarness<T>(
  options: ProviderConformanceSuiteOptions,
  scenario: TestkitScenarioOptions | undefined,
  fn: (harness: TestkitHarness) => Promise<T>,
): Promise<T> {
  const harness = await options.createHarness(scenario);
  try {
    return await fn(harness);
  } finally {
    await harness.cleanup?.();
  }
}

/**
 * Registra la suite de conformidad del SDK para un proveedor de estacionamiento,
 * cubriendo éxito multi-flujo, rechazos definitivos, saldo insuficiente,
 * timeout posterior a ejecución (sin duplicar sesión) y doble pulsación concurrente.
 */
export function registerProviderConformanceSuite(
  options: ProviderConformanceSuiteOptions,
): void {
  const supportsRejectNext = options.faultCapabilities?.rejectNext ?? true;
  const supportsPriceChanged = options.faultCapabilities?.priceChanged ?? true;
  const supportsTimeoutAfterExecute =
    options.faultCapabilities?.timeoutAfterExecute ?? true;
  const supportsTimeoutBeforeExecute =
    options.faultCapabilities?.timeoutBeforeExecute ?? true;
  const supportsOffline = options.faultCapabilities?.offline ?? true;

  describe(options.suiteName, () => {
    it('verifies provider descriptor, registry compliance and expected flow/idempotency metadata', async () => {
      await runWithHarness(options, undefined, async (harness) => {
        const descriptor = await harness.registry.verifyProviderDescriptor(
          harness.provider.id,
          {
            cityId: harness.cityId,
            providerId: harness.provider.id,
            correlationId: 'testkit-describe',
          },
        );
        expect(providerDescriptorSchema.parse(descriptor)).toEqual(descriptor);
        expect(
          await harness.client.describeProvider({ cityId: harness.cityId }),
        ).toEqual(descriptor);

        if (options.expectedFlows !== undefined) {
          expect(descriptor.flows).toEqual([...options.expectedFlows]);
        }
        if (options.expectedNativeIdempotency !== undefined) {
          expect(descriptor.supportsNativeIdempotency).toBe(
            options.expectedNativeIdempotency,
          );
        }
        if (options.expectedCapabilities !== undefined) {
          for (const capability of options.expectedCapabilities) {
            expect(descriptor.capabilities[capability]).toBeDefined();
          }
        }
      });
    });

    it('executes full success lifecycle (start -> extend -> STOP_PREVIEW -> stop) with separated session/payment states, receipts, history and optional flows', async () => {
      await runWithHarness(options, undefined, async (harness) => {
        const descriptor = await harness.client.describeProvider({
          cityId: harness.cityId,
        });
        const caps = descriptor.capabilities;
        const hasBalance = caps.BALANCE !== undefined;
        let currentBalanceMinor = hasBalance
          ? (await harness.client.getBalance({ cityId: harness.cityId }))
              .minorUnits
          : 0;

        // 1. Prepare & confirm START
        const prepStart = await harness.client.getParkingOptions({
          cityId: harness.cityId,
          zoneRef: harness.validZoneRef,
          vehicle: harness.vehicle,
          ...(harness.startDurationSeconds !== undefined
            ? { durationSeconds: harness.startDurationSeconds }
            : {}),
        });
        expect(prepStart.kind).toBe('prepared');
        if (prepStart.kind !== 'prepared') {
          throw new Error('Expected prepared start operation');
        }
        expect(preparedOperationSchema.parse(prepStart.prepared)).toEqual(
          prepStart.prepared,
        );

        const startStep = pickSelectedStep(
          prepStart.prepared,
          harness.startDurationSeconds,
        );
        const expectedStartCharge = computePreparedCostMinorUnits(
          prepStart.prepared,
          startStep,
        );

        const startRes = await harness.client.startParking({
          cityId: harness.cityId,
          prepared: prepStart.prepared,
          ...(startStep !== undefined ? { selectedStep: startStep } : {}),
        });
        expect(parkingOutcomeSchema.parse(startRes.outcome)).toEqual(
          startRes.outcome,
        );
        expect(startRes.outcome.kind).toBe('confirmed');
        expect(startRes.operation.status).toBe('ACTIVE');
        expect(harness.getConfirmCallCount()).toBe(1);
        expect(await harness.client.getPendingOperations()).toHaveLength(0);

        if (startRes.outcome.kind !== 'confirmed' || !startRes.outcome.session) {
          throw new Error('Expected confirmed start outcome with session');
        }
        const activeSession = parkingSessionSchema.parse(
          startRes.outcome.session,
        );
        expect(activeSession.status).toBe('ACTIVE');
        expect(activeSession.environment).toBe(harness.environment);
        expect(descriptor.flows).toContain(activeSession.flow);
        if (options.expectedFlows !== undefined) {
          expect(options.expectedFlows).toContain(activeSession.flow);
        }

        if (activeSession.flow === 'start-stop') {
          expect(activeSession.paymentStatus).toBe('PREAUTHORIZED');
          expect(activeSession.confirmedEndAt).toBeUndefined();
          expect(activeSession.maxEndAt).toBeDefined();
          expect(activeSession.settlement?.authorizedAmount?.minorUnits).toBe(
            expectedStartCharge,
          );
          expect(activeSession.settlement?.capturedAmount).toBeUndefined();
          expect(activeSession.settlement?.settledAmount).toBeUndefined();
          expect(activeSession.settlement?.refundedAmount).toBeUndefined();
          expect(activeSession.settlement?.releasedHoldAmount).toBeUndefined();
        } else {
          expect(['BALANCE_DEDUCTED', 'CAPTURED']).toContain(
            activeSession.paymentStatus,
          );
          expect(activeSession.confirmedEndAt).toBeDefined();
        }

        if (hasBalance) {
          const balAfterStart = await harness.client.getBalance({
            cityId: harness.cityId,
          });
          expect(balAfterStart.minorUnits).toBe(
            currentBalanceMinor - expectedStartCharge,
          );
          currentBalanceMinor = balAfterStart.minorUnits;
        }

        if (caps.TICKET_LOOKUP !== undefined) {
          const remoteActive = await harness.client.getActiveSessions({
            cityId: harness.cityId,
            vehicle: harness.vehicle,
          });
          expect(remoteActive).toHaveLength(1);
        }
        expect(
          await getVehicleLocalSessions(harness, harness.vehicle, true),
        ).toHaveLength(1);

        const ticketRef = activeSession.providerTicketRef ?? activeSession.id;

        // 2. EXTEND (when supported and applicable to flow)
        if (
          caps.EXTEND !== undefined &&
          activeSession.flow !== 'start-stop' &&
          activeSession.extensionPermitted !== false
        ) {
          const extendDuration = harness.extendDurationSeconds ?? 900;
          const prepExtend = await harness.client.getExtendOptions({
            cityId: harness.cityId,
            ticketRef,
            vehicle: harness.vehicle,
            durationSeconds: extendDuration,
          });
          expect(prepExtend.kind).toBe('prepared');
          if (prepExtend.kind !== 'prepared') {
            throw new Error('Expected prepared extend operation');
          }
          const extendStep = pickSelectedStep(prepExtend.prepared, extendDuration);
          const expectedExtendCharge = computePreparedCostMinorUnits(
            prepExtend.prepared,
            extendStep,
          );

          const extendRes = await harness.client.extendParking({
            cityId: harness.cityId,
            prepared: prepExtend.prepared,
            ...(extendStep !== undefined ? { selectedStep: extendStep } : {}),
          });
          expect(extendRes.outcome.kind).toBe('confirmed');
          expect(extendRes.operation.status).toBe('ACTIVE');
          if (
            extendRes.outcome.kind !== 'confirmed' ||
            !extendRes.outcome.session
          ) {
            throw new Error('Expected confirmed extend outcome with session');
          }
          const extendedSession = parkingSessionSchema.parse(
            extendRes.outcome.session,
          );
          expect(extendedSession.flow).toBe(activeSession.flow);
          expect(extendedSession.status).toBe('ACTIVE');
          expect(Date.parse(extendedSession.confirmedEndAt!)).toBeGreaterThan(
            Date.parse(activeSession.confirmedEndAt!),
          );

          if (hasBalance) {
            const balAfterExtend = await harness.client.getBalance({
              cityId: harness.cityId,
            });
            expect(balAfterExtend.minorUnits).toBe(
              currentBalanceMinor - expectedExtendCharge,
            );
            currentBalanceMinor = balAfterExtend.minorUnits;
          }
          expect(
            await getVehicleLocalSessions(harness, harness.vehicle, true),
          ).toHaveLength(1);
        }

        // 3. STOP_PREVIEW + STOP (when supported)
        if (caps.STOP !== undefined) {
          harness.clock.advanceBySeconds(harness.stopAdvanceSeconds ?? 900);

          let expectedRefundMinor = 0;
          let expectedSettledMinor: number | undefined;
          let stopRes;
          if (caps.STOP_PREVIEW !== undefined) {
            const stopPreview = await harness.client.previewStop({
              cityId: harness.cityId,
              ticketRef,
              vehicle: harness.vehicle,
            });
            expect(stopPreview.kind).toBe('prepared');
            if (stopPreview.kind !== 'prepared') {
              throw new Error('Expected prepared stop preview');
            }
            expectedRefundMinor =
              stopPreview.prepared.quote?.refund?.minorUnits ?? 0;
            expectedSettledMinor =
              stopPreview.prepared.quote?.total.minorUnits;
            stopRes = await harness.client.stopParking({
              cityId: harness.cityId,
              prepared: stopPreview.prepared,
            });
          } else {
            stopRes = await harness.client.stopParking({
              cityId: harness.cityId,
              ticketRef,
              vehicle: harness.vehicle,
            });
          }

          expect(stopRes.outcome.kind).toBe('confirmed');
          expect(stopRes.operation.status).toBe('ENDED');
          if (
            stopRes.outcome.kind !== 'confirmed' ||
            !stopRes.outcome.session
          ) {
            throw new Error('Expected confirmed stop outcome with session');
          }
          const endedSession = parkingSessionSchema.parse(
            stopRes.outcome.session,
          );
          expect(endedSession.flow).toBe(activeSession.flow);
          expect(endedSession.status).toBe('ENDED');
          expect(endedSession.endedAt).toBeDefined();
          expect(endedSession.extensionPermitted).toBe(false);

          if (activeSession.flow === 'start-stop') {
            expect(expectedRefundMinor).toBe(0);
            expect(endedSession.settlement?.refundedAmount).toBeUndefined();
            expect(endedSession.settlement?.authorizedAmount?.minorUnits).toBe(
              expectedStartCharge,
            );
            if (caps.STOP_PREVIEW !== undefined) {
              expect(expectedSettledMinor).toBeDefined();
            }
            const settledMinor =
              endedSession.settlement?.settledAmount?.minorUnits;
            expect(settledMinor).toBeTypeOf('number');
            expect(settledMinor).toBeLessThanOrEqual(expectedStartCharge);
            if (expectedSettledMinor !== undefined) {
              expect(settledMinor).toBe(expectedSettledMinor);
            }
            const expectedReleasedHold = expectedStartCharge - settledMinor!;
            if (expectedReleasedHold > 0) {
              expect(
                endedSession.settlement?.releasedHoldAmount?.minorUnits,
              ).toBe(expectedReleasedHold);
            }
            expect(endedSession.paymentStatus).toBe(
              settledMinor === 0 ? 'HOLD_RELEASED' : 'SETTLED',
            );
          } else if (expectedRefundMinor > 0) {
            expect(endedSession.paymentStatus).toBe('REFUNDED');
            expect(endedSession.settlement?.refundedAmount?.minorUnits).toBe(
              expectedRefundMinor,
            );
          } else {
            expect(['SETTLED', 'CAPTURED', 'BALANCE_DEDUCTED']).toContain(
              endedSession.paymentStatus,
            );
          }

          if (hasBalance) {
            const balAfterStop = await harness.client.getBalance({
              cityId: harness.cityId,
            });
            expect(balAfterStop.minorUnits).toBe(
              currentBalanceMinor + expectedRefundMinor,
            );
            currentBalanceMinor = balAfterStop.minorUnits;
          }

          if (caps.TICKET_LOOKUP !== undefined) {
            expect(
              await harness.client.getActiveSessions({
                cityId: harness.cityId,
                vehicle: harness.vehicle,
              }),
            ).toEqual([]);
          }
          expect(
            await getVehicleLocalSessions(harness, harness.vehicle, true),
          ).toHaveLength(0);
          const allLocal = await getVehicleLocalSessions(
            harness,
            harness.vehicle,
            false,
          );
          expect(allLocal.some((s) => s.id === endedSession.id && s.status === 'ENDED')).toBe(
            true,
          );

          if (caps.RECEIPT !== undefined) {
            const receipt = await harness.client.getReceipt({
              cityId: harness.cityId,
              sessionId: endedSession.id,
              providerTicketRef: ticketRef,
            });
            expect(parkingReceiptSchema.parse(receipt)).toEqual(receipt);
            if (expectedSettledMinor !== undefined) {
              expect(receipt.total.minorUnits).toBe(expectedSettledMinor);
            }
          }

          if (
            caps.OPERATION_LOOKUP !== undefined &&
            typeof harness.provider.getHistory === 'function'
          ) {
            const history = await harness.client.getHistory({
              cityId: harness.cityId,
              vehicle: harness.vehicle,
            });
            expect(history.length).toBeGreaterThanOrEqual(1);
            for (const entry of history) {
              expect(historyEntrySchema.parse(entry)).toEqual(entry);
            }
          }
        }

        // 4. Optional non-refundable tariff verification
        if (harness.nonRefundableTariffRef !== undefined) {
          expect(caps.STOP).toBeDefined();
          const nonRefRes = await harness.client.startParking({
            cityId: harness.cityId,
            zoneRef: harness.validZoneRef,
            tariffRef: harness.nonRefundableTariffRef,
            vehicle: harness.vehicle,
            ...(harness.startDurationSeconds !== undefined
              ? { durationSeconds: harness.startDurationSeconds }
              : {}),
          });
          expect(nonRefRes.outcome.kind).toBe('confirmed');
          if (
            nonRefRes.outcome.kind === 'confirmed' &&
            nonRefRes.outcome.session
          ) {
            const nonRefTicketRef =
              nonRefRes.outcome.session.providerTicketRef ??
              nonRefRes.outcome.session.id;
            const balBeforeNonRefStop = hasBalance
              ? (await harness.client.getBalance({ cityId: harness.cityId }))
                  .minorUnits
              : 0;
            harness.clock.advanceBySeconds(harness.stopAdvanceSeconds ?? 900);
            const nonRefStop = await harness.client.stopParking({
              cityId: harness.cityId,
              ticketRef: nonRefTicketRef,
              vehicle: harness.vehicle,
            });
            expect(nonRefStop.outcome.kind).toBe('confirmed');
            if (
              nonRefStop.outcome.kind === 'confirmed' &&
              nonRefStop.outcome.session
            ) {
              expect(nonRefStop.outcome.session.refundable).toBe(false);
              expect(nonRefStop.outcome.session.paymentStatus).toBe('SETTLED');
              expect(
                nonRefStop.outcome.session.settlement?.refundedAmount,
              ).toBeUndefined();
            }
            if (hasBalance) {
              const balAfterNonRefStop = await harness.client.getBalance({
                cityId: harness.cityId,
              });
              expect(balAfterNonRefStop.minorUnits).toBe(balBeforeNonRefStop);
              currentBalanceMinor = balAfterNonRefStop.minorUnits;
            }
          }
        }

        // 5. Optional notice cancellation lifecycle
        if (harness.cancellableNoticeRef !== undefined) {
          expect(caps.CANCEL_NOTICE).toBeDefined();
          if (caps.LIST_NOTICES !== undefined) {
            const noticesBefore = await harness.client.listNotices({
              cityId: harness.cityId,
              vehicle: harness.vehicle,
            });
            expect(
              noticesBefore.some(
                (n) => n.noticeRef === harness.cancellableNoticeRef,
              ),
            ).toBe(true);
          }

          const previewNotice = await harness.client.previewCancelNotice({
            cityId: harness.cityId,
            noticeRef: harness.cancellableNoticeRef,
            vehicle: harness.vehicle,
          });
          expect(previewNotice.kind).toBe('prepared');
          if (previewNotice.kind !== 'prepared') {
            throw new Error('Expected prepared cancel-notice');
          }
          const expectedNoticeCharge = computePreparedCostMinorUnits(
            previewNotice.prepared,
          );

          const cancelRes = await harness.client.cancelNotice({
            cityId: harness.cityId,
            prepared: previewNotice.prepared,
          });
          expect(cancelRes.outcome.kind).toBe('confirmed');
          expect(cancelRes.operation.status).toBe('ENDED');
          if (hasBalance) {
            const balAfterNotice = await harness.client.getBalance({
              cityId: harness.cityId,
            });
            expect(balAfterNotice.minorUnits).toBe(
              currentBalanceMinor - expectedNoticeCharge,
            );
          }
          if (caps.LIST_NOTICES !== undefined) {
            const noticesAfter = await harness.client.listNotices({
              cityId: harness.cityId,
              vehicle: harness.vehicle,
            });
            expect(
              noticesAfter.some(
                (n) => n.noticeRef === harness.cancellableNoticeRef,
              ),
            ).toBe(false);
          }
        }
      });
    });

    it('handles definitive rejections on prepare/confirm without corrupting active sessions or balance and releases locks for retry', async () => {
      await runWithHarness(options, undefined, async (harness) => {
        const descriptor = await harness.client.describeProvider({
          cityId: harness.cityId,
        });
        const caps = descriptor.capabilities;
        const hasBalance = caps.BALANCE !== undefined;
        const initialBalanceMinor = hasBalance
          ? (await harness.client.getBalance({ cityId: harness.cityId }))
              .minorUnits
          : 0;

        // 1. Unknown transactional zone
        const unknownZoneRes = await harness.client.startParking({
          cityId: harness.cityId,
          zoneRef: harness.invalidZoneRef ?? 'UNKNOWN_ZONE_ZZZ',
          vehicle: harness.vehicle,
          ...(harness.startDurationSeconds !== undefined
            ? { durationSeconds: harness.startDurationSeconds }
            : {}),
        });
        expect(unknownZoneRes.outcome).toMatchObject({
          kind: 'rejected',
          code: 'ZONE_UNKNOWN',
        });
        expect(unknownZoneRes.operation.status).toBe('REJECTED');

        // 2. Cartographic namespace ID rejected
        if (harness.cartographicZoneId !== undefined) {
          const cartoRes = await harness.client.startParking({
            cityId: harness.cityId,
            zoneRef: harness.cartographicZoneId,
            vehicle: harness.vehicle,
            ...(harness.startDurationSeconds !== undefined
              ? { durationSeconds: harness.startDurationSeconds }
              : {}),
          });
          expect(cartoRes.outcome).toMatchObject({
            kind: 'rejected',
            code: 'ZONE_UNKNOWN',
          });
          expect(cartoRes.operation.status).toBe('REJECTED');
        }

        // 3. Non-cancellable notice rejected
        if (harness.nonCancellableNoticeRef !== undefined) {
          expect(caps.CANCEL_NOTICE).toBeDefined();
          const badNoticeRes = await harness.client.cancelNotice({
            cityId: harness.cityId,
            noticeRef: harness.nonCancellableNoticeRef,
            vehicle: harness.vehicle,
          });
          expect(badNoticeRes.outcome).toMatchObject({
            kind: 'rejected',
            code: 'CONFLICT',
          });
          expect(badNoticeRes.operation.status).toBe('REJECTED');
        }

        if (hasBalance) {
          expect(
            (await harness.client.getBalance({ cityId: harness.cityId }))
              .minorUnits,
          ).toBe(initialBalanceMinor);
        }
        expect(
          await getVehicleLocalSessions(harness, harness.vehicle, true),
        ).toHaveLength(0);
        expect(await harness.client.getPendingOperations()).toHaveLength(0);

        // 4. Injected rejections on prepare and confirm release locks cleanly
        if (supportsRejectNext) {
          expect(harness.faults?.injectRejectNext).toBeTypeOf('function');
          const injectRejectNext = harness.faults!.injectRejectNext!;
          injectRejectNext({
            target: 'prepare',
            intentKind: 'start',
            code: 'PROVIDER_ERROR',
          });
          const prepRejectRes = await harness.client.startParking({
            cityId: harness.cityId,
            zoneRef: harness.validZoneRef,
            vehicle: harness.vehicle,
            ...(harness.startDurationSeconds !== undefined
              ? { durationSeconds: harness.startDurationSeconds }
              : {}),
          });
          expect(prepRejectRes.outcome).toMatchObject({
            kind: 'rejected',
            code: 'PROVIDER_ERROR',
          });
          expect(prepRejectRes.operation.status).toBe('REJECTED');
          expect(
            await getVehicleLocalSessions(harness, harness.vehicle, true),
          ).toHaveLength(0);

          injectRejectNext({
            target: 'confirm',
            intentKind: 'start',
            code: 'PROVIDER_ERROR',
          });
          const confirmRejectRes = await harness.client.startParking({
            cityId: harness.cityId,
            zoneRef: harness.validZoneRef,
            vehicle: harness.vehicle,
            ...(harness.startDurationSeconds !== undefined
              ? { durationSeconds: harness.startDurationSeconds }
              : {}),
          });
          expect(confirmRejectRes.outcome).toMatchObject({
            kind: 'rejected',
            code: 'PROVIDER_ERROR',
          });
          expect(confirmRejectRes.operation.status).toBe('REJECTED');
          expect(await harness.client.getPendingOperations()).toHaveLength(0);
          expect(
            await getVehicleLocalSessions(harness, harness.vehicle, true),
          ).toHaveLength(0);
          if (hasBalance) {
            expect(
              (await harness.client.getBalance({ cityId: harness.cityId }))
                .minorUnits,
            ).toBe(initialBalanceMinor);
          }

          // Clean retry succeeds immediately after rejection
          const cleanStart = await harness.client.startParking({
            cityId: harness.cityId,
            zoneRef: harness.validZoneRef,
            vehicle: harness.vehicle,
            ...(harness.startDurationSeconds !== undefined
              ? { durationSeconds: harness.startDurationSeconds }
              : {}),
          });
          expect(cleanStart.outcome.kind).toBe('confirmed');
          if (
            cleanStart.outcome.kind !== 'confirmed' ||
            !cleanStart.outcome.session
          ) {
            throw new Error('Expected confirmed clean start after rejection');
          }
          const activeSession = cleanStart.outcome.session;
          const ticketRef = activeSession.providerTicketRef ?? activeSession.id;
          const balAfterStart = hasBalance
            ? (await harness.client.getBalance({ cityId: harness.cityId }))
                .minorUnits
            : 0;

          if (
            caps.EXTEND !== undefined &&
            activeSession.flow !== 'start-stop' &&
            activeSession.extensionPermitted !== false
          ) {
            injectRejectNext({
              target: 'confirm',
              intentKind: 'extend',
              code: 'PROVIDER_ERROR',
            });
            const extReject = await harness.client.extendParking({
              cityId: harness.cityId,
              ticketRef,
              vehicle: harness.vehicle,
              durationSeconds: harness.extendDurationSeconds ?? 900,
            });
            expect(extReject.outcome).toMatchObject({
              kind: 'rejected',
              code: 'PROVIDER_ERROR',
            });
            expect(extReject.operation.status).toBe('REJECTED');
            const localAfterExtReject = await getVehicleLocalSessions(
              harness,
              harness.vehicle,
              true,
            );
            expect(localAfterExtReject).toHaveLength(1);
            expect(localAfterExtReject[0]?.confirmedEndAt).toBe(
              activeSession.confirmedEndAt,
            );
            if (hasBalance) {
              expect(
                (await harness.client.getBalance({ cityId: harness.cityId }))
                  .minorUnits,
              ).toBe(balAfterStart);
            }
          }

          if (caps.STOP !== undefined) {
            injectRejectNext({
              target: 'confirm',
              intentKind: 'stop',
              code: 'PROVIDER_ERROR',
            });
            const stopReject = await harness.client.stopParking({
              cityId: harness.cityId,
              ticketRef,
              vehicle: harness.vehicle,
            });
            expect(stopReject.outcome).toMatchObject({
              kind: 'rejected',
              code: 'PROVIDER_ERROR',
            });
            expect(stopReject.operation.status).toBe('REJECTED');
            const localAfterStopReject = await getVehicleLocalSessions(
              harness,
              harness.vehicle,
              true,
            );
            expect(localAfterStopReject).toHaveLength(1);
            expect(localAfterStopReject[0]?.confirmedEndAt).toBe(
              activeSession.confirmedEndAt,
            );
            if (hasBalance) {
              expect(
                (await harness.client.getBalance({ cityId: harness.cityId }))
                  .minorUnits,
              ).toBe(balAfterStart);
            }
          }
        }
      });

      // 5. Price-changed (QUOTE_EXPIRED) rejection on confirm
      if (supportsPriceChanged) {
        await runWithHarness(options, undefined, async (harness) => {
          expect(harness.faults?.injectPriceChanged).toBeTypeOf('function');
          const descriptor = await harness.client.describeProvider({
            cityId: harness.cityId,
          });
          const hasBalance = descriptor.capabilities.BALANCE !== undefined;
          const balanceBefore = hasBalance
            ? (await harness.client.getBalance({ cityId: harness.cityId }))
                .minorUnits
            : 0;

          const preparedRes = await harness.client.getParkingOptions({
            cityId: harness.cityId,
            zoneRef: harness.validZoneRef,
            vehicle: harness.vehicle,
            ...(harness.startDurationSeconds !== undefined
              ? { durationSeconds: harness.startDurationSeconds }
              : {}),
          });
          expect(preparedRes.kind).toBe('prepared');
          if (preparedRes.kind !== 'prepared') {
            throw new Error(
              'Expected prepared start for price-changed scenario',
            );
          }
          const selectedStep = pickSelectedStep(
            preparedRes.prepared,
            harness.startDurationSeconds,
          );

          harness.faults!.injectPriceChanged!();
          const priceChangedRes = await harness.client.startParking({
            cityId: harness.cityId,
            prepared: preparedRes.prepared,
            ...(selectedStep !== undefined ? { selectedStep } : {}),
          });
          expect(priceChangedRes.outcome).toMatchObject({
            kind: 'rejected',
            code: 'QUOTE_EXPIRED',
          });
          expect(priceChangedRes.operation.status).toBe('REJECTED');
          expect(
            await getVehicleLocalSessions(harness, harness.vehicle, true),
          ).toHaveLength(0);
          if (hasBalance) {
            expect(
              (await harness.client.getBalance({ cityId: harness.cityId }))
                .minorUnits,
            ).toBe(balanceBefore);
          }
        });
      }
    });

    it('handles insufficient balance on start/extend/cancel-notice and completes recovery only after external recharge settles', async () => {
      const lowBalance = options.insufficientBalanceMinorUnits;
      await runWithHarness(
        options,
        lowBalance !== undefined
          ? { initialBalanceMinorUnits: lowBalance }
          : undefined,
        async (harness) => {
          const descriptor = await harness.client.describeProvider({
            cityId: harness.cityId,
          });
          const caps = descriptor.capabilities;

          if (lowBalance === undefined) {
            expect(caps.BALANCE).toBeUndefined();
            expect(caps.RECHARGE).toBeUndefined();
            expect(options.expectedCapabilities?.includes('RECHARGE') ?? false).toBe(false);
            expect(harness.rechargeAmount).toBeUndefined();
            expect(harness.completeRecharge).toBeUndefined();
            if (supportsRejectNext) {
              expect(harness.faults?.injectRejectNext).toBeTypeOf('function');
              harness.faults!.injectRejectNext!({
                target: 'confirm',
                intentKind: 'start',
                code: 'INSUFFICIENT_BALANCE',
              });
              const rej = await harness.client.startParking({
                cityId: harness.cityId,
                zoneRef: harness.validZoneRef,
                vehicle: harness.vehicle,
                ...(harness.startDurationSeconds !== undefined
                  ? { durationSeconds: harness.startDurationSeconds }
                  : {}),
              });
              expect(rej.outcome).toMatchObject({
                kind: 'rejected',
                code: 'INSUFFICIENT_BALANCE',
              });
              expect(rej.operation.status).toBe('REJECTED');
              expect(
                await getVehicleLocalSessions(harness, harness.vehicle, true),
              ).toHaveLength(0);
              expect(await harness.client.getPendingOperations()).toHaveLength(
                0,
              );

              const retryClean = await harness.client.startParking({
                cityId: harness.cityId,
                zoneRef: harness.validZoneRef,
                vehicle: harness.vehicle,
                ...(harness.startDurationSeconds !== undefined
                  ? { durationSeconds: harness.startDurationSeconds }
                  : {}),
              });
              expect(retryClean.outcome.kind).toBe('confirmed');
            }
            return;
          }

          expect(caps.BALANCE).toBeDefined();
          expect(
            (await harness.client.getBalance({ cityId: harness.cityId }))
              .minorUnits,
          ).toBe(lowBalance);

          // 1. Insufficient balance on START
          const startLowRes = await harness.client.startParking({
            cityId: harness.cityId,
            zoneRef: harness.validZoneRef,
            vehicle: harness.vehicle,
            ...(harness.startDurationSeconds !== undefined
              ? { durationSeconds: harness.startDurationSeconds }
              : {}),
          });
          expect(startLowRes.outcome).toMatchObject({
            kind: 'rejected',
            code: 'INSUFFICIENT_BALANCE',
          });
          expect(startLowRes.operation.status).toBe('REJECTED');
          expect(
            (await harness.client.getBalance({ cityId: harness.cityId }))
              .minorUnits,
          ).toBe(lowBalance);
          expect(
            await getVehicleLocalSessions(harness, harness.vehicle, true),
          ).toHaveLength(0);
          expect(await harness.client.getPendingOperations()).toHaveLength(0);

          // 2. Insufficient balance on CANCEL_NOTICE
          if (harness.cancellableNoticeRef !== undefined) {
            expect(caps.CANCEL_NOTICE).toBeDefined();
            const noticeLowRes = await harness.client.cancelNotice({
              cityId: harness.cityId,
              noticeRef: harness.cancellableNoticeRef,
              vehicle: harness.vehicle,
            });
            expect(noticeLowRes.outcome).toMatchObject({
              kind: 'rejected',
              code: 'INSUFFICIENT_BALANCE',
            });
            expect(noticeLowRes.operation.status).toBe('REJECTED');
            expect(
              (await harness.client.getBalance({ cityId: harness.cityId }))
                .minorUnits,
            ).toBe(lowBalance);
          }

          // 3. External recharge does NOT credit balance until completed externally
          if (
            caps.RECHARGE !== undefined ||
            options.expectedCapabilities?.includes('RECHARGE') ||
            harness.rechargeAmount !== undefined ||
            harness.completeRecharge !== undefined
          ) {
            expect(caps.RECHARGE).toBeDefined();
            expect(harness.completeRecharge).toBeTypeOf('function');
            const rechargeAmount = harness.rechargeAmount ?? {
              minorUnits: 500,
              currency: 'EUR',
            };
            const rechargeRes = await harness.client.startRecharge({
              cityId: harness.cityId,
              amount: rechargeAmount,
            });
            expect(externalActionSchema.parse(rechargeRes.action)).toEqual(
              rechargeRes.action,
            );
            assertExternalActionSafe(rechargeRes.action);
            expect(
              (await harness.client.getBalance({ cityId: harness.cityId }))
                .minorUnits,
            ).toBe(lowBalance);

            await harness.completeRecharge!(rechargeRes.action);
            expect(
              (await harness.client.getBalance({ cityId: harness.cityId }))
                .minorUnits,
            ).toBe(lowBalance + rechargeAmount.minorUnits);

            const startAfterRecharge = await harness.client.startParking({
              cityId: harness.cityId,
              zoneRef: harness.validZoneRef,
              vehicle: harness.vehicle,
              ...(harness.startDurationSeconds !== undefined
                ? { durationSeconds: harness.startDurationSeconds }
                : {}),
            });
            expect(startAfterRecharge.outcome.kind).toBe('confirmed');
            expect(startAfterRecharge.operation.status).toBe('ACTIVE');
            expect(
              await getVehicleLocalSessions(harness, harness.vehicle, true),
            ).toHaveLength(1);
          }
        },
      );

      // 4. Insufficient balance on EXTEND preserves active session and balance
      if (options.extendInsufficientBalanceMinorUnits !== undefined) {
        await runWithHarness(
          options,
          {
            initialBalanceMinorUnits:
              options.extendInsufficientBalanceMinorUnits,
          },
          async (harness) => {
            const descriptor = await harness.client.describeProvider({
              cityId: harness.cityId,
            });
            expect(descriptor.capabilities.EXTEND).toBeDefined();
            expect(descriptor.capabilities.BALANCE).toBeDefined();

            const startRes = await harness.client.startParking({
              cityId: harness.cityId,
              zoneRef: harness.validZoneRef,
              vehicle: harness.vehicle,
              ...(harness.startDurationSeconds !== undefined
                ? { durationSeconds: harness.startDurationSeconds }
                : {}),
            });
            expect(startRes.outcome.kind).toBe('confirmed');
            if (
              startRes.outcome.kind !== 'confirmed' ||
              !startRes.outcome.session
            ) {
              throw new Error('Expected confirmed start');
            }
            const activeSession = startRes.outcome.session;
            const balAfterStart = (
              await harness.client.getBalance({ cityId: harness.cityId })
            ).minorUnits;

            const extendLowRes = await harness.client.extendParking({
              cityId: harness.cityId,
              ticketRef: activeSession.providerTicketRef ?? activeSession.id,
              vehicle: harness.vehicle,
              durationSeconds: harness.extendDurationSeconds ?? 900,
            });
            expect(extendLowRes.outcome).toMatchObject({
              kind: 'rejected',
              code: 'INSUFFICIENT_BALANCE',
            });
            expect(extendLowRes.operation.status).toBe('REJECTED');
            expect(
              (await harness.client.getBalance({ cityId: harness.cityId }))
                .minorUnits,
            ).toBe(balAfterStart);

            const localActive = await getVehicleLocalSessions(
              harness,
              harness.vehicle,
              true,
            );
            expect(localActive).toHaveLength(1);
            expect(localActive[0]?.confirmedEndAt).toBe(
              activeSession.confirmedEndAt,
            );
          },
        );
      }
    });

    it.skipIf(!supportsTimeoutAfterExecute)(
      'recovers post-execution timeout (timeout-after-execute) via deferred reconciliation without duplicating sessions or resending confirm',
      async () => {
        await runWithHarness(
          options,
          { autoReconcileOnUnknown: false },
          async (harness) => {
            expect(harness.faults?.injectTimeoutAfterExecute).toBeTypeOf(
              'function',
            );
            const injectTimeoutAfterExecute =
              harness.faults!.injectTimeoutAfterExecute!;
            const descriptor = await harness.client.describeProvider({
              cityId: harness.cityId,
            });
            const caps = descriptor.capabilities;
            const hasBalance = caps.BALANCE !== undefined;
            const initialBalance = hasBalance
              ? (await harness.client.getBalance({ cityId: harness.cityId }))
                  .minorUnits
              : 0;

            // 1. START timeout-after-execute
            const prepStart = await harness.client.getParkingOptions({
              cityId: harness.cityId,
              zoneRef: harness.validZoneRef,
              vehicle: harness.vehicle,
              ...(harness.startDurationSeconds !== undefined
                ? { durationSeconds: harness.startDurationSeconds }
                : {}),
            });
            if (prepStart.kind !== 'prepared') {
              throw new Error('Expected prepared start');
            }
            const startStep = pickSelectedStep(
              prepStart.prepared,
              harness.startDurationSeconds,
            );
            const expectedStartCharge = computePreparedCostMinorUnits(
              prepStart.prepared,
              startStep,
            );

            const beforeStartConfirms = harness.getConfirmCallCount();
            injectTimeoutAfterExecute({
              target: 'confirm',
              intentKind: 'start',
            });
          const startUnknown = await harness.client.startParking({
            cityId: harness.cityId,
            prepared: prepStart.prepared,
            ...(startStep !== undefined ? { selectedStep: startStep } : {}),
          });
          expect(startUnknown.outcome.kind).toBe('unknown');
          expect(startUnknown.operation.status).toBe('UNKNOWN');
          expect(startUnknown.operation.paymentStatus).toBe('UNKNOWN');
          expect(harness.getConfirmCallCount()).toBe(beforeStartConfirms + 1);
          expect(await harness.client.getPendingOperations()).toHaveLength(1);

          // Blind retry while UNKNOWN is blocked before confirm
          await expect(
            harness.client.startParking({
              cityId: harness.cityId,
              zoneRef: harness.validZoneRef,
              vehicle: {
                ...harness.vehicle,
                plate: makePlateVariant(harness.vehicle.plate),
              },
              ...(harness.startDurationSeconds !== undefined
                ? { durationSeconds: harness.startDurationSeconds }
                : {}),
            }),
          ).rejects.toSatisfy(
            (err: unknown) => err instanceof SdkError && err.code === 'CONFLICT',
          );
          expect(harness.getConfirmCallCount()).toBe(beforeStartConfirms + 1);

          const recStart = await harness.client.recoverPendingOperations();
          expect(recStart).toHaveLength(1);
          expect(recStart[0]?.resolution).toBe('reconciled_confirmed');
          expect(recStart[0]?.safeToRetry).toBe(false);
          expect(recStart[0]?.operation.status).toBe('ACTIVE');
          expect(recStart[0]?.session?.status).toBe('ACTIVE');
          expect(harness.getConfirmCallCount()).toBe(beforeStartConfirms + 1);
          expect(await harness.client.getPendingOperations()).toHaveLength(0);
          expect(await harness.client.recoverPendingOperations()).toEqual([]);

          if (caps.TICKET_LOOKUP !== undefined) {
            expect(
              await harness.client.getActiveSessions({
                cityId: harness.cityId,
                vehicle: harness.vehicle,
              }),
            ).toHaveLength(1);
          }
          const activeAfterStartRec = await getVehicleLocalSessions(
            harness,
            harness.vehicle,
            true,
          );
          expect(activeAfterStartRec).toHaveLength(1);

          let currentBalanceMinor = initialBalance;
          if (hasBalance) {
            const balAfterStart = await harness.client.getBalance({
              cityId: harness.cityId,
            });
            expect(balAfterStart.minorUnits).toBe(
              initialBalance - expectedStartCharge,
            );
            currentBalanceMinor = balAfterStart.minorUnits;
          }

          const startedSession = recStart[0]!.session!;
          const ticketRef = startedSession.providerTicketRef ?? startedSession.id;

          // 2. EXTEND timeout-after-execute
          if (
            caps.EXTEND !== undefined &&
            startedSession.flow !== 'start-stop' &&
            startedSession.extensionPermitted !== false
          ) {
            const extendDuration = harness.extendDurationSeconds ?? 900;
            const prepExtend = await harness.client.getExtendOptions({
              cityId: harness.cityId,
              ticketRef,
              vehicle: harness.vehicle,
              durationSeconds: extendDuration,
            });
            if (prepExtend.kind !== 'prepared') {
              throw new Error('Expected prepared extend');
            }
            const extendStep = pickSelectedStep(
              prepExtend.prepared,
              extendDuration,
            );
            const expectedExtendCharge = computePreparedCostMinorUnits(
              prepExtend.prepared,
              extendStep,
            );

            const beforeExtendConfirms = harness.getConfirmCallCount();
            injectTimeoutAfterExecute({
              target: 'confirm',
              intentKind: 'extend',
            });
            const extendUnknown = await harness.client.extendParking({
              cityId: harness.cityId,
              prepared: prepExtend.prepared,
              ...(extendStep !== undefined ? { selectedStep: extendStep } : {}),
            });
            expect(extendUnknown.outcome.kind).toBe('unknown');
            expect(extendUnknown.operation.status).toBe('UNKNOWN');

            await expect(
              harness.client.extendParking({
                cityId: harness.cityId,
                ticketRef,
                vehicle: harness.vehicle,
                durationSeconds: extendDuration,
              }),
            ).rejects.toSatisfy(
              (err: unknown) => err instanceof SdkError && err.code === 'CONFLICT',
            );
            expect(harness.getConfirmCallCount()).toBe(beforeExtendConfirms + 1);

            const recExtend = await harness.client.recoverPendingOperations();
            expect(recExtend).toHaveLength(1);
            expect(recExtend[0]?.resolution).toBe('reconciled_confirmed');
            expect(recExtend[0]?.safeToRetry).toBe(false);
            expect(recExtend[0]?.operation.status).toBe('ACTIVE');
            expect(harness.getConfirmCallCount()).toBe(beforeExtendConfirms + 1);
            expect(
              Date.parse(recExtend[0]!.session!.confirmedEndAt!),
            ).toBeGreaterThan(Date.parse(startedSession.confirmedEndAt!));

            if (caps.TICKET_LOOKUP !== undefined) {
              expect(
                await harness.client.getActiveSessions({
                  cityId: harness.cityId,
                  vehicle: harness.vehicle,
                }),
              ).toHaveLength(1);
            }
            expect(
              await getVehicleLocalSessions(harness, harness.vehicle, true),
            ).toHaveLength(1);

            if (hasBalance) {
              const balAfterExtend = await harness.client.getBalance({
                cityId: harness.cityId,
              });
              expect(balAfterExtend.minorUnits).toBe(
                currentBalanceMinor - expectedExtendCharge,
              );
              currentBalanceMinor = balAfterExtend.minorUnits;
            }
          }

          // 3. STOP timeout-after-execute
          if (caps.STOP !== undefined) {
            harness.clock.advanceBySeconds(harness.stopAdvanceSeconds ?? 900);
            let expectedRefundMinor = 0;
            let prepStopPrepared: PreparedOperation | undefined;
            if (caps.STOP_PREVIEW !== undefined) {
              const stopPreview = await harness.client.previewStop({
                cityId: harness.cityId,
                ticketRef,
                vehicle: harness.vehicle,
              });
              if (stopPreview.kind !== 'prepared') {
                throw new Error('Expected prepared stop preview');
              }
              prepStopPrepared = stopPreview.prepared;
              expectedRefundMinor =
                stopPreview.prepared.quote?.refund?.minorUnits ?? 0;
            }

            const beforeStopConfirms = harness.getConfirmCallCount();
            injectTimeoutAfterExecute({
              target: 'confirm',
              intentKind: 'stop',
            });
            const stopUnknown =
              prepStopPrepared !== undefined
                ? await harness.client.stopParking({
                    cityId: harness.cityId,
                    prepared: prepStopPrepared,
                  })
                : await harness.client.stopParking({
                    cityId: harness.cityId,
                    ticketRef,
                    vehicle: harness.vehicle,
                  });
            expect(stopUnknown.outcome.kind).toBe('unknown');
            expect(stopUnknown.operation.status).toBe('UNKNOWN');

            await expect(
              harness.client.stopParking({
                cityId: harness.cityId,
                ticketRef,
                vehicle: harness.vehicle,
              }),
            ).rejects.toSatisfy(
              (err: unknown) => err instanceof SdkError && err.code === 'CONFLICT',
            );
            expect(harness.getConfirmCallCount()).toBe(beforeStopConfirms + 1);

            const recStop = await harness.client.recoverPendingOperations();
            expect(recStop).toHaveLength(1);
            expect(recStop[0]?.resolution).toBe('reconciled_confirmed');
            expect(recStop[0]?.safeToRetry).toBe(false);
            expect(recStop[0]?.operation.status).toBe('ENDED');
            expect(recStop[0]?.session?.status).toBe('ENDED');
            expect(harness.getConfirmCallCount()).toBe(beforeStopConfirms + 1);

            if (caps.TICKET_LOOKUP !== undefined) {
              expect(
                await harness.client.getActiveSessions({
                  cityId: harness.cityId,
                  vehicle: harness.vehicle,
                }),
              ).toEqual([]);
            }
            expect(
              await getVehicleLocalSessions(harness, harness.vehicle, true),
            ).toHaveLength(0);

            if (hasBalance) {
              const balAfterStop = await harness.client.getBalance({
                cityId: harness.cityId,
              });
              expect(balAfterStop.minorUnits).toBe(
                currentBalanceMinor + expectedRefundMinor,
              );
            }
          }
        },
      );

      // 4. CANCEL_NOTICE timeout-after-execute in isolated harness
      await runWithHarness(
        options,
        { autoReconcileOnUnknown: false },
        async (noticeHarness) => {
          const noticeDescriptor =
            await noticeHarness.client.describeProvider({
              cityId: noticeHarness.cityId,
            });
          if (noticeHarness.cancellableNoticeRef === undefined) {
            return;
          }
          expect(noticeDescriptor.capabilities.CANCEL_NOTICE).toBeDefined();
          expect(noticeHarness.faults?.injectTimeoutAfterExecute).toBeTypeOf(
            'function',
          );
          const hasNoticeBalance =
            noticeDescriptor.capabilities.BALANCE !== undefined;
          const balBefore = hasNoticeBalance
            ? (
                await noticeHarness.client.getBalance({
                  cityId: noticeHarness.cityId,
                })
              ).minorUnits
            : 0;
          const previewNotice = await noticeHarness.client.previewCancelNotice({
            cityId: noticeHarness.cityId,
            noticeRef: noticeHarness.cancellableNoticeRef,
            vehicle: noticeHarness.vehicle,
          });
          if (previewNotice.kind !== 'prepared') {
            throw new Error('Expected prepared cancel-notice');
          }
          const expectedCharge = computePreparedCostMinorUnits(
            previewNotice.prepared,
          );

          noticeHarness.faults!.injectTimeoutAfterExecute!({
            target: 'confirm',
            intentKind: 'cancel-notice',
          });
          const cancelUnknown = await noticeHarness.client.cancelNotice({
            cityId: noticeHarness.cityId,
            prepared: previewNotice.prepared,
          });
          expect(cancelUnknown.outcome.kind).toBe('unknown');
          expect(cancelUnknown.operation.status).toBe('UNKNOWN');
          expect(noticeHarness.getConfirmCallCount()).toBe(1);

          await expect(
            noticeHarness.client.cancelNotice({
              cityId: noticeHarness.cityId,
              noticeRef: noticeHarness.cancellableNoticeRef,
              vehicle: noticeHarness.vehicle,
            }),
          ).rejects.toSatisfy(
            (err: unknown) => err instanceof SdkError && err.code === 'CONFLICT',
          );
          expect(noticeHarness.getConfirmCallCount()).toBe(1);

          const recNotice =
            await noticeHarness.client.recoverPendingOperations();
          expect(recNotice).toHaveLength(1);
          expect(recNotice[0]?.resolution).toBe('reconciled_confirmed');
          expect(recNotice[0]?.safeToRetry).toBe(false);
          expect(recNotice[0]?.operation.status).toBe('ENDED');
          expect(noticeHarness.getConfirmCallCount()).toBe(1);
          if (hasNoticeBalance) {
            expect(
              (
                await noticeHarness.client.getBalance({
                  cityId: noticeHarness.cityId,
                })
              ).minorUnits,
            ).toBe(balBefore - expectedCharge);
          }
        },
      );
      },
    );

    it.skipIf(!supportsTimeoutAfterExecute)(
      'auto-reconciles post-execution timeout (autoReconcileOnUnknown: true) in a single call without duplicating sessions',
      async () => {
        await runWithHarness(
          options,
          { autoReconcileOnUnknown: true },
          async (harness) => {
            expect(harness.faults?.injectTimeoutAfterExecute).toBeTypeOf(
              'function',
            );
            const injectTimeoutAfterExecute =
              harness.faults!.injectTimeoutAfterExecute!;
            const descriptor = await harness.client.describeProvider({
              cityId: harness.cityId,
            });
            const caps = descriptor.capabilities;
            const hasBalance = caps.BALANCE !== undefined;
            const initialBalance = hasBalance
              ? (await harness.client.getBalance({ cityId: harness.cityId }))
                  .minorUnits
              : 0;

            const prepStart = await harness.client.getParkingOptions({
              cityId: harness.cityId,
              zoneRef: harness.validZoneRef,
              vehicle: harness.vehicle,
              ...(harness.startDurationSeconds !== undefined
                ? { durationSeconds: harness.startDurationSeconds }
                : {}),
            });
            if (prepStart.kind !== 'prepared') {
              throw new Error('Expected prepared start');
            }
            const startStep = pickSelectedStep(
              prepStart.prepared,
              harness.startDurationSeconds,
            );
            const startCharge = computePreparedCostMinorUnits(
              prepStart.prepared,
              startStep,
            );

            injectTimeoutAfterExecute({
              target: 'confirm',
              intentKind: 'start',
            });
          const startRes = await harness.client.startParking({
            cityId: harness.cityId,
            prepared: prepStart.prepared,
            ...(startStep !== undefined ? { selectedStep: startStep } : {}),
          });
          expect(startRes.outcome.kind).toBe('confirmed');
          expect(startRes.reconciliation?.resolution).toBe(
            'reconciled_confirmed',
          );
          expect(startRes.reconciliation?.safeToRetry).toBe(false);
          expect(startRes.operation.status).toBe('ACTIVE');
          expect(harness.getConfirmCallCount()).toBe(1);
          expect(await harness.client.getPendingOperations()).toHaveLength(0);
          expect(
            await getVehicleLocalSessions(harness, harness.vehicle, true),
          ).toHaveLength(1);

          let currentBalance = initialBalance;
          if (hasBalance) {
            currentBalance = (
              await harness.client.getBalance({ cityId: harness.cityId })
            ).minorUnits;
            expect(currentBalance).toBe(initialBalance - startCharge);
          }

          if (
            startRes.outcome.kind !== 'confirmed' ||
            !startRes.outcome.session
          ) {
            throw new Error('Expected auto-reconciled session');
          }
          const session = startRes.outcome.session;
          const ticketRef = session.providerTicketRef ?? session.id;

          if (
            caps.EXTEND !== undefined &&
            session.flow !== 'start-stop' &&
            session.extensionPermitted !== false
          ) {
            const extendDuration = harness.extendDurationSeconds ?? 900;
            const prepExtend = await harness.client.getExtendOptions({
              cityId: harness.cityId,
              ticketRef,
              vehicle: harness.vehicle,
              durationSeconds: extendDuration,
            });
            if (prepExtend.kind !== 'prepared') {
              throw new Error('Expected prepared extend');
            }
            const extendStep = pickSelectedStep(
              prepExtend.prepared,
              extendDuration,
            );
            const extendCharge = computePreparedCostMinorUnits(
              prepExtend.prepared,
              extendStep,
            );

            const beforeExtendConfirms = harness.getConfirmCallCount();
            injectTimeoutAfterExecute({
              target: 'confirm',
              intentKind: 'extend',
            });
            const extendRes = await harness.client.extendParking({
              cityId: harness.cityId,
              prepared: prepExtend.prepared,
              ...(extendStep !== undefined ? { selectedStep: extendStep } : {}),
            });
            expect(extendRes.outcome.kind).toBe('confirmed');
            expect(extendRes.reconciliation?.resolution).toBe(
              'reconciled_confirmed',
            );
            expect(extendRes.operation.status).toBe('ACTIVE');
            expect(harness.getConfirmCallCount()).toBe(beforeExtendConfirms + 1);
            expect(
              await getVehicleLocalSessions(harness, harness.vehicle, true),
            ).toHaveLength(1);
            if (hasBalance) {
              const balAfterExtend = (
                await harness.client.getBalance({ cityId: harness.cityId })
              ).minorUnits;
              expect(balAfterExtend).toBe(currentBalance - extendCharge);
              currentBalance = balAfterExtend;
            }
          }

          if (caps.STOP !== undefined) {
            harness.clock.advanceBySeconds(harness.stopAdvanceSeconds ?? 900);
            let expectedRefundMinor = 0;
            let preparedStop: PreparedOperation | undefined;
            if (caps.STOP_PREVIEW !== undefined) {
              const stopPreview = await harness.client.previewStop({
                cityId: harness.cityId,
                ticketRef,
                vehicle: harness.vehicle,
              });
              if (stopPreview.kind !== 'prepared') {
                throw new Error('Expected prepared stop preview');
              }
              preparedStop = stopPreview.prepared;
              expectedRefundMinor =
                stopPreview.prepared.quote?.refund?.minorUnits ?? 0;
            }
            const beforeStopConfirms = harness.getConfirmCallCount();
            injectTimeoutAfterExecute({
              target: 'confirm',
              intentKind: 'stop',
            });
            const stopRes =
              preparedStop !== undefined
                ? await harness.client.stopParking({
                    cityId: harness.cityId,
                    prepared: preparedStop,
                  })
                : await harness.client.stopParking({
                    cityId: harness.cityId,
                    ticketRef,
                    vehicle: harness.vehicle,
                  });
            expect(stopRes.outcome.kind).toBe('confirmed');
            expect(stopRes.reconciliation?.resolution).toBe(
              'reconciled_confirmed',
            );
            expect(stopRes.operation.status).toBe('ENDED');
            expect(harness.getConfirmCallCount()).toBe(beforeStopConfirms + 1);
            expect(
              await getVehicleLocalSessions(harness, harness.vehicle, true),
            ).toHaveLength(0);
            if (hasBalance) {
              expect(
                (await harness.client.getBalance({ cityId: harness.cityId }))
                  .minorUnits,
              ).toBe(currentBalance + expectedRefundMinor);
            }
          }
        },
      );
      },
    );

    it.skipIf(!supportsTimeoutBeforeExecute)(
      'reconciles pre-execution timeout (timeout-before-execute) safely for retry',
      async () => {
        await runWithHarness(
          options,
          { autoReconcileOnUnknown: false },
          async (harness) => {
            expect(harness.faults?.injectTimeoutBeforeExecute).toBeTypeOf(
              'function',
            );
            const descriptor = await harness.client.describeProvider({
              cityId: harness.cityId,
            });
            const hasBalance = descriptor.capabilities.BALANCE !== undefined;
            const initialBalance = hasBalance
              ? (await harness.client.getBalance({ cityId: harness.cityId }))
                  .minorUnits
              : 0;

            harness.faults!.injectTimeoutBeforeExecute!({
              target: 'confirm',
              intentKind: 'start',
            });
            const startBefore = await harness.client.startParking({
              cityId: harness.cityId,
              zoneRef: harness.validZoneRef,
              vehicle: harness.vehicle,
              ...(harness.startDurationSeconds !== undefined
                ? { durationSeconds: harness.startDurationSeconds }
                : {}),
            });
            expect(startBefore.outcome.kind).toBe('unknown');
            expect(startBefore.operation.status).toBe('UNKNOWN');
            expect(harness.getConfirmCallCount()).toBe(1);
            expect(
              await getVehicleLocalSessions(harness, harness.vehicle, true),
            ).toHaveLength(0);
            if (hasBalance) {
              expect(
                (await harness.client.getBalance({ cityId: harness.cityId }))
                  .minorUnits,
              ).toBe(initialBalance);
            }

            if (!descriptor.supportsNativeIdempotency) {
              const earlyRec = await harness.client.recoverPendingOperations();
              expect(earlyRec[0]?.resolution).toBe('still_unknown');
              expect(earlyRec[0]?.safeToRetry).toBe(false);

              harness.clock.advanceBySeconds(
                harness.quoteTtlAdvanceSeconds ?? 361,
              );
              const expiredRec =
                await harness.client.recoverPendingOperations();
              expect(expiredRec).toHaveLength(1);
              expect(expiredRec[0]?.resolution).toBe(
                'reconciled_not_executed',
              );
              expect(expiredRec[0]?.safeToRetry).toBe(true);
              expect(expiredRec[0]?.operation.status).toBe('REJECTED');
            } else {
              const nativeRec = await harness.client.recoverPendingOperations();
              expect(nativeRec).toHaveLength(1);
              expect(nativeRec[0]?.resolution).toBe('reconciled_rejected');
              expect(nativeRec[0]?.safeToRetry).toBe(true);
              expect(nativeRec[0]?.operation.status).toBe('REJECTED');
            }

            const manualRetry = await harness.client.startParking({
              cityId: harness.cityId,
              zoneRef: harness.validZoneRef,
              vehicle: harness.vehicle,
              ...(harness.startDurationSeconds !== undefined
                ? { durationSeconds: harness.startDurationSeconds }
                : {}),
            });
            expect(manualRetry.outcome.kind).toBe('confirmed');
            expect(manualRetry.operation.status).toBe('ACTIVE');
            expect(harness.getConfirmCallCount()).toBe(2);
            expect(
              await getVehicleLocalSessions(harness, harness.vehicle, true),
            ).toHaveLength(1);
          },
        );
      },
    );

    it.skipIf(!supportsTimeoutAfterExecute || !supportsOffline)(
      'retries transient OFFLINE during post-execution timeout recovery',
      async () => {
        await runWithHarness(
          options,
          { autoReconcileOnUnknown: false },
          async (harness) => {
            expect(harness.faults?.injectTimeoutAfterExecute).toBeTypeOf(
              'function',
            );
            expect(harness.faults?.injectOffline).toBeTypeOf('function');
            const descriptor = await harness.client.describeProvider({
              cityId: harness.cityId,
            });
            harness.faults!.injectTimeoutAfterExecute!({
              target: 'confirm',
              intentKind: 'start',
            });
            const startUnknown = await harness.client.startParking({
              cityId: harness.cityId,
              zoneRef: harness.validZoneRef,
              vehicle: harness.vehicle,
              ...(harness.startDurationSeconds !== undefined
                ? { durationSeconds: harness.startDurationSeconds }
                : {}),
            });
            expect(startUnknown.operation.status).toBe('UNKNOWN');

            harness.faults!.injectOffline!({
              target: descriptor.supportsNativeIdempotency
                ? 'lookupOperation'
                : 'getActiveSessions',
              remainingCalls: 1,
            });

            const sleepDelays: number[] = [];
            const recovered = await harness.client.recoverPendingOperations({
              sleep: async (ms) => {
                sleepDelays.push(ms);
              },
              baseDelayMs: 1,
              maxDelayMs: 2,
            });
            expect(sleepDelays).toHaveLength(1);
            expect(sleepDelays[0]).toBeGreaterThanOrEqual(0);
            expect(recovered).toHaveLength(1);
            expect(recovered[0]?.resolution).toBe('reconciled_confirmed');
            expect(recovered[0]?.operation.status).toBe('ACTIVE');
            expect(harness.getConfirmCallCount()).toBe(1);
            expect(
              await getVehicleLocalSessions(harness, harness.vehicle, true),
            ).toHaveLength(1);
          },
        );
      },
    );

    it('blocks concurrent double-tap with normalized plate variants so confirm runs at most once', async () => {
      await runWithHarness(options, undefined, async (harness) => {
        const variantVehicle: VehicleRef = {
          ...harness.vehicle,
          plate: makePlateVariant(harness.vehicle.plate),
        };

        const [resA, resB] = await Promise.allSettled([
          harness.client.startParking({
            cityId: harness.cityId,
            zoneRef: harness.validZoneRef,
            vehicle: harness.vehicle,
            ...(harness.startDurationSeconds !== undefined
              ? { durationSeconds: harness.startDurationSeconds }
              : {}),
          }),
          harness.client.startParking({
            cityId: harness.cityId,
            zoneRef: harness.validZoneRef,
            vehicle: variantVehicle,
            ...(harness.startDurationSeconds !== undefined
              ? { durationSeconds: harness.startDurationSeconds }
              : {}),
          }),
        ]);

        const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
        const rejected = [resA, resB].filter((r) => r.status === 'rejected');

        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect(rejected[0]?.reason).toBeInstanceOf(SdkError);
        expect((rejected[0]?.reason as SdkError).code).toBe('CONFLICT');
        expect(fulfilled[0]?.value.outcome.kind).toBe('confirmed');
        expect(fulfilled[0]?.value.operation.status).toBe('ACTIVE');
        expect(harness.getConfirmCallCount()).toBe(1);
        expect(
          await getVehicleLocalSessions(harness, harness.vehicle, true),
        ).toHaveLength(1);
      });
    });
  });
}
