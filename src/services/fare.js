/**
 * Independent Fare Calculation Engine.
 * Decoupled from matching logic so pricing policies, taxes, and rounding can evolve safely.
 */

function toMinorUnits(amount) {
  return Math.round(Number(amount || 0) * 100);
}

function fromMinorUnits(minor) {
  return Math.round(minor) / 100;
}

/**
 * Estimates total auto-rickshaw fare from road distance, waiting time, and extra charges.
 */
export function estimateTotalFare({
  distanceKm = 0,
  waitingMinutes = 0,
  extraCharges = 0,
  config = {},
} = {}) {
  const minBaseFare = config.minBaseFare ?? 25;
  const perKmRate = config.perKmRate ?? 15;
  const waitingRatePerMin = config.waitingRatePerMin ?? 2;
  const freeWaitingMinutes = config.freeWaitingMinutes ?? 3;

  const billableWaitMins = Math.max(0, Number(waitingMinutes || 0) - freeWaitingMinutes);
  const distanceCharge = Math.max(0, Number(distanceKm || 0)) * perKmRate;
  const waitCharge = billableWaitMins * waitingRatePerMin;
  const extras = Math.max(0, Number(extraCharges || 0));
  const rawTotal = Math.max(minBaseFare, minBaseFare + distanceCharge + waitCharge + extras);

  return {
    baseFare: fromMinorUnits(toMinorUnits(minBaseFare)),
    distanceCharge: fromMinorUnits(toMinorUnits(distanceCharge)),
    waitingCharge: fromMinorUnits(toMinorUnits(waitCharge)),
    extraCharges: fromMinorUnits(toMinorUnits(extras)),
    totalFare: fromMinorUnits(toMinorUnits(rawTotal)),
  };
}

/**
 * Distributes `totalMinor` integer minor units across weighted shares using the largest-remainder method
 * so the sum of individual shares ALWAYS equals `totalMinor` exactly.
 */
function allocateMinorUnits(totalMinor, weights) {
  const count = weights.length;
  if (count === 0) return [];
  const totalWeight = weights.reduce((acc, w) => acc + Math.max(0, w), 0);
  const effectiveWeights = totalWeight > 0 ? weights : weights.map(() => 1);
  const effectiveTotal = effectiveWeights.reduce((acc, w) => acc + w, 0);

  const rawShares = effectiveWeights.map((w) => (totalMinor * w) / effectiveTotal);
  const floors = rawShares.map((s) => Math.floor(s));
  let remainder = totalMinor - floors.reduce((acc, f) => acc + f, 0);

  const order = rawShares
    .map((s, idx) => ({ idx, frac: s - floors[idx] }))
    .sort((a, b) => b.frac - a.frac || a.idx - b.idx);

  for (let i = 0; i < remainder; i++) {
    floors[order[i % order.length].idx] += 1;
  }
  return floors;
}

/**
 * Calculates a transparent fare breakdown for equal or distance-weighted splitting.
 * Guarantees sum(shares.map(s => s.total)) === breakdown.totalFare (exact currency reconciliation).
 */
export function calculateFareSplit({
  totalFare,
  passengers,
  mode = 'equal',
  waitingMinutes = 0,
  extraCharges = 0,
  minimumShare = 0,
  currency = 'INR',
  fareConfig = {},
} = {}) {
  const list = Array.isArray(passengers) ? passengers : [];
  if (list.length === 0) {
    throw new Error('At least one passenger is required for fare calculation.');
  }

  const baseNum = Number(totalFare);
  if (!Number.isFinite(baseNum) || baseNum < 0) {
    throw new Error('totalFare must be a non-negative number.');
  }

  const waitingRate = fareConfig.waitingRatePerMin ?? 2;
  const freeWait = fareConfig.freeWaitingMinutes ?? 3;
  const billableWaitMins = Math.max(0, Number(waitingMinutes || 0) - freeWait);
  const waitingChargeMinor = toMinorUnits(billableWaitMins * waitingRate);
  const extraChargeMinor = toMinorUnits(Math.max(0, Number(extraCharges || 0)));
  const baseFareMinor = toMinorUnits(baseNum);
  const minTotalMinor = toMinorUnits(fareConfig.minBaseFare ?? 0);
  const grossMinor = Math.max(minTotalMinor, baseFareMinor + waitingChargeMinor + extraChargeMinor);

  const splitMode = mode === 'distance' ? 'distance' : 'equal';
  const weights =
    splitMode === 'distance'
      ? list.map((p) => {
          const d = Number(p.distanceKm);
          return Number.isFinite(d) && d > 0 ? d : 1;
        })
      : list.map(() => 1);

  const totalWeight = weights.reduce((acc, w) => acc + w, 0);
  const allocatedMinor = allocateMinorUnits(grossMinor, weights);

  // Enforce per-passenger minimum only if feasible without exceeding grossMinor
  const minShareMinor = toMinorUnits(Math.max(0, Number(minimumShare || 0)));
  let finalMinor = allocatedMinor;
  if (minShareMinor > 0 && minShareMinor * list.length <= grossMinor) {
    const adjusted = [...allocatedMinor];
    const deficitIndices = [];
    let deficit = 0;
    for (let i = 0; i < adjusted.length; i++) {
      if (adjusted[i] < minShareMinor) {
        deficit += minShareMinor - adjusted[i];
        adjusted[i] = minShareMinor;
        deficitIndices.push(i);
      }
    }
    if (deficit > 0) {
      const surplusIndices = adjusted
        .map((val, idx) => ({ idx, surplus: val - minShareMinor }))
        .filter((x) => x.surplus > 0)
        .sort((a, b) => b.surplus - a.surplus);
      for (const entry of surplusIndices) {
        if (deficit <= 0) break;
        const take = Math.min(deficit, entry.surplus);
        adjusted[entry.idx] -= take;
        deficit -= take;
      }
    }
    finalMinor = adjusted;
  }

  const shares = list.map((p, idx) => {
    const amountMinor = finalMinor[idx];
    const ratio = totalWeight > 0 ? weights[idx] / totalWeight : 1 / list.length;
    return {
      userId: p.userId ?? p.id,
      name: p.name || null,
      distanceKm: Number.isFinite(Number(p.distanceKm)) ? Number(p.distanceKm) : null,
      weightRatio: Math.round(ratio * 10000) / 10000,
      amount: fromMinorUnits(amountMinor),
      amountMinor,
    };
  });

  const sumMinor = shares.reduce((acc, s) => acc + s.amountMinor, 0);
  const roundingAdjustmentMinor = grossMinor - sumMinor;

  return {
    currency,
    mode: splitMode,
    baseFare: fromMinorUnits(baseFareMinor),
    waitingMinutes: Math.max(0, Number(waitingMinutes || 0)),
    waitingCharge: fromMinorUnits(waitingChargeMinor),
    extraCharges: fromMinorUnits(extraChargeMinor),
    totalFare: fromMinorUnits(grossMinor),
    totalFareMinor: grossMinor,
    roundingAdjustment: fromMinorUnits(roundingAdjustmentMinor),
    reconciled: sumMinor === grossMinor,
    shares,
  };
}

/**
 * Recalculates fare after a passenger cancellation and flags everyone whose share increased
 * so the system NEVER silently increases any passenger's contribution without confirmation.
 */
export function recalculateAfterCancellation({
  totalFare,
  remainingPassengers,
  previousAgreedFares = new Map(),
  mode = 'equal',
  waitingMinutes = 0,
  extraCharges = 0,
  currency = 'INR',
  fareConfig = {},
} = {}) {
  const breakdown = calculateFareSplit({
    totalFare,
    passengers: remainingPassengers,
    mode,
    waitingMinutes,
    extraCharges,
    currency,
    fareConfig,
  });

  const changes = breakdown.shares.map((share) => {
    const prevRaw = previousAgreedFares instanceof Map
      ? previousAgreedFares.get(share.userId)
      : previousAgreedFares?.[share.userId];
    const previousAmount = Number.isFinite(Number(prevRaw)) ? Number(prevRaw) : null;
    const increased = previousAmount !== null && share.amount > previousAmount;
    const delta = previousAmount !== null ? fromMinorUnits(toMinorUnits(share.amount - previousAmount)) : 0;
    return {
      userId: share.userId,
      previousAmount,
      proposedAmount: share.amount,
      delta,
      requiresConfirmation: increased,
    };
  });

  return {
    breakdown,
    changes,
    requiresAnyConfirmation: changes.some((c) => c.requiresConfirmation),
  };
}
