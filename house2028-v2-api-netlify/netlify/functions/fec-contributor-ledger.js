const { initializeBlobs, createCache } = require("./lib/fec-identity-cache");
const {
  reconcileInternal
} = require('./fec-transaction-reconciliation.js');

const identity =
  require('./fec-contributor-identity.js');

const {
  resolveBulkIdentities
} = require('./fec-bulk-identity.js');

const VERSION = '1.3.1';
const {reconciled, cooldown} = require('./lib/fec-ledger-cache');

const MAX_BULK_IDENTITIES = 500;
const BULK_BATCH_SIZE = 100;
const MAX_HISTORICAL_IDENTITIES = 5;

const LOOKUP_BUDGET_MS = 24000;
const REQUEST_RESERVE_MS = 8000;

const respond = (statusCode, data) => ({
  statusCode,
  headers: {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store'
  },
  body: JSON.stringify(data)
});

const money = n => n / 100;

const pct = (n, d) =>
  d ? Number((100 * n / d).toFixed(2)) : null;

const validId = id =>
  /^C\d{8}$/.test(id || '');

function safeAdd(a, b) {
  const result = a + b;

  if (!Number.isSafeInteger(result)) {
    throw Error('Unsafe financial amount');
  }

  return result;
}

function hasLookupTime(started) {
  return (
    Date.now() - started + REQUEST_RESERVE_MS
    <= LOOKUP_BUDGET_MS
  );
}

// ========================================
// CONTRIBUTOR LEDGER
// ========================================

exports.handler = async event => {
  initializeBlobs(event);

  const started = Date.now();

  if (event.httpMethod !== 'GET') {
    return respond(405, {
      success: false,
      error: 'Method not allowed.'
    });
  }

  try {

    // ====================================
    // 1. FINANCIAL RECONCILIATION
    // ====================================

    const {response, metrics: transactionCache} = await reconciled(event, reconcileInternal);

    const data = JSON.parse(response.body);

    if (
      response.statusCode !== 200 ||
      !data.success
    ) {
      return response;
    }

    const {
      committeeId,
      cycle,
      category,
      financialControl,
      coverage,
      status
    } = data;

    if (
      status !== 'transaction_controls_matched' ||
      financialControl?.financialControlMatch
        !== true ||
      !Array.isArray(data.internalRecords)
    ) {

      return respond(200, {
        success: true,
        ledgerVersion: VERSION,
        committeeId,
        cycle,
        category,
        status: 'ledger_blocked',
        reconciliationStatus: status,
        retrieval: data.retrieval || null,
        transactionCache,
        reconciliationDurationMs: data.durationMs,
        financialControl,
        coverage,
        complete: false,
        contributorRankingsReady: false
      });
    }

    // ====================================
    // 2. GROUP RECONCILED TRANSACTIONS
    // ====================================

    const groups = new Map();

    let net = 0;
    let gross = 0;

    let missingNet = 0;
    let missingGross = 0;
    let missingCount = 0;

    for (const row of data.internalRecords) {

      if (
        row.amount == null ||
        !Number.isFinite(Number(row.amount))
      ) {
        throw Error('Invalid amount');
      }

      const amount =
        Math.round(Number(row.amount) * 100);

      if (!Number.isSafeInteger(amount)) {
        throw Error('Invalid amount');
      }

      net = safeAdd(net, amount);

      gross = safeAdd(
        gross,
        Math.abs(amount)
      );

      const id = String(
        row.contributorCommitteeId || ''
      ).trim().toUpperCase();

      if (!validId(id)) {

        missingNet = safeAdd(
          missingNet,
          amount
        );

        missingGross = safeAdd(
          missingGross,
          Math.abs(amount)
        );

        missingCount++;

        continue;
      }

      if (!groups.has(id)) {

        groups.set(id, {
          committeeId: id,
          net: 0,
          gross: 0,
          count: 0,
          names: new Set()
        });
      }

      const g = groups.get(id);

      g.net = safeAdd(g.net, amount);

      g.gross = safeAdd(
        g.gross,
        Math.abs(amount)
      );

      g.count++;

      if (row.contributorName) {
        g.names.add(row.contributorName);
      }
    }

    // ====================================
    // 3. FINANCIAL CONTROL GATE
    // ====================================

    if (
      financialControl.observedAmount == null ||
      financialControl.expectedAmount == null ||

      net !== Math.round(
        financialControl.observedAmount * 100
      ) ||

      net !== Math.round(
        financialControl.expectedAmount * 100
      ) ||

      data.internalRecords.length !==
        data.reconciliation.includedRecords
    ) {
      throw Error('Ledger control mismatch');
    }

    const ids = [...groups.keys()].sort();

    // Internal processing priority only.
    // This is not a public contributor ranking.

    const prioritizedIds = [...ids].sort(
      (a, b) =>
        groups.get(b).gross -
        groups.get(a).gross ||
        a.localeCompare(b)
    );

    // ====================================
    // 4. BULK GENERAL IDENTITY RESOLUTION
    // ====================================

    const bulkResolved = new Map();
    const bulkAttemptedIds = new Set();

    const selectedBulkIds =
      prioritizedIds.slice(
        0,
        MAX_BULK_IDENTITIES
      );

    const bulkDiagnostics = [];
    const bulkCache = [];
    let historicalCache = null;

    let bulkRequestsMade = 0;
    let bulkLookupFailed = false;
    let bulkRateLimited = false;
    let bulkRetryAfter = null;
    let bulkBudgetExhausted = false;

    const apiKey = process.env.FEC_API_KEY;

    // Two 100-ID batches per wave.
    // Check the time budget before each wave.

    const waveSize = BULK_BATCH_SIZE * 2;

    for (
      let offset = 0;
      offset < selectedBulkIds.length;
      offset += waveSize
    ) {

      if (bulkRateLimited) break;

      if (!hasLookupTime(started)) {

        bulkBudgetExhausted = true;
        break;
      }

      const wave = selectedBulkIds.slice(
        offset,
        offset + waveSize
      );

      try {

        const result =
          await resolveBulkIdentities(
            wave,
            cycle,
            apiKey
          );

        if (
          !result.success ||
          Number(result.cycle) !== cycle ||
          !Array.isArray(result.identities)
        ) {
          throw Error('Bulk identity failure');
        }

        if (result.cache) bulkCache.push(result.cache);
        const unprocessed = new Set(
          result.retrieval?.unprocessedIds || []
        );

        for (const id of wave) {

          if (!unprocessed.has(id)) {
            bulkAttemptedIds.add(id);
          }
        }

        bulkRequestsMade +=
          result.retrieval?.apiRequestsMade || 0;

        bulkDiagnostics.push(
          ...(result.batchDiagnostics || [])
        );

        const waveSet = new Set(wave);

        for (const item of result.identities) {

          if (waveSet.has(item.committeeId)) {

            bulkResolved.set(
              item.committeeId,
              item
            );
          }
        }

        if (
          result.retrieval?.retrievalComplete
          !== true
        ) {
          bulkLookupFailed = true;
        }

        if (result.retrieval?.rateLimited) {

          bulkRateLimited = true;

          bulkRetryAfter =
            result.retrieval.retryAfter ?? null;
        }

      } catch {

        bulkLookupFailed = true;

        // Preserve all financial records even
        // when identity enrichment fails.

        break;
      }
    }

    // ====================================
    // 5. HISTORICAL CLASSIFICATION
    // ====================================

    const historyStore = createCache('historical', cycle);
    const historicalCandidates = selectedBulkIds;
    const historicalResolved = await historyStore.readMany(historicalCandidates);
    const cachedHistoricalCount = historicalResolved.size;
    const pending = historicalCandidates.filter(id => !historicalResolved.has(id));
    const retryStore = cooldown(cycle);
    const cooling = await retryStore.read(pending);
    const eligible = pending.filter(id => !cooling.has(id));
    const selectedHistoricalIds = eligible.slice(0, MAX_HISTORICAL_IDENTITIES);
    let historicalLookupFailed = false;
    let historicalLookupAttempted = false;
    let historicalBudgetExhausted = false;
    let historicalNewCache = null;
    if (selectedHistoricalIds.length && !bulkRateLimited) {
      if (hasLookupTime(started)) {
        historicalLookupAttempted = true;
        try {
          const r = await identity.handler({...event, queryStringParameters: {
            cycle: String(cycle), committeeIds: selectedHistoricalIds.join(',')
          }});
          const d = JSON.parse(r.body);
          if (r.statusCode !== 200 || !d.success || !Array.isArray(d.identities)) {
            throw Error('Historical identity lookup failed');
          }
          historicalNewCache = d.cache || null;
          const selected = new Set(selectedHistoricalIds);
          for (const item of d.identities) {
            if (selected.has(item.committeeId) && Number(item.cycle) === cycle) {
              historicalResolved.set(item.committeeId, item);
            }
          }
          historicalLookupFailed = selectedHistoricalIds.some(id =>
            historicalResolved.get(id)?.cycleClassificationVerified !== true);
        } catch { historicalLookupFailed = true; }
        await retryStore.write(selectedHistoricalIds.filter(id => historicalResolved.get(id)?.cycleClassificationVerified !== true));
      } else { historicalBudgetExhausted = true; }
    }
    historicalCache = historyStore.stats();

    // ====================================
    // 6. MERGE IDENTITIES WITH LEDGER
    // ====================================

    let verifiedGross = 0;
    let verifiedNet = 0;

    let classifiedGross = 0;
    let classifiedNet = 0;

    let verifiedCount = 0;
    let classifiedCount = 0;

    let groupedNet = 0;
    let groupedGross = 0;
    let groupedCount = 0;

    const classifications = new Map();

    // Preserve alphabetical output ordering.
    // Do not publish definitive rankings.

    const contributors = ids.map(id => {

      const g = groups.get(id);

      const b = bulkResolved.get(id);

      const h = historicalResolved.get(id);

      const verified =
        b?.identityVerified === true ||
        h?.identityVerified === true;

      const classified =
        h?.identityVerified === true &&
        h?.cycleClassificationVerified === true &&
        Boolean(
          h?.classificationForCycle
            ?.committeeCategory
        );

      if (verified) {

        verifiedGross = safeAdd(
          verifiedGross,
          g.gross
        );

        verifiedNet = safeAdd(
          verifiedNet,
          g.net
        );

        verifiedCount++;
      }

      if (classified) {

        classifiedGross = safeAdd(
          classifiedGross,
          g.gross
        );

        classifiedNet = safeAdd(
          classifiedNet,
          g.net
        );

        classifiedCount++;
      }

      const classificationKey = classified
        ? h.classificationForCycle.committeeCategory
        : 'unresolved';

      const c =
        classifications.get(classificationKey) ||
        {net: 0, gross: 0};

      c.net = safeAdd(c.net, g.net);
      c.gross = safeAdd(c.gross, g.gross);

      classifications.set(
        classificationKey,
        c
      );

      groupedNet = safeAdd(
        groupedNet,
        g.net
      );

      groupedGross = safeAdd(
        groupedGross,
        g.gross
      );

      groupedCount += g.count;

      let identityStatus = 'not_resolved';

      if (classified) {

        identityStatus =
          'identity_and_cycle_resolved';

      } else if (verified) {

        identityStatus =
          'identity_verified';

      } else if (b?.status) {

        identityStatus = b.status;
      }

      return {

        committeeId: id,

        reportedNames:
          [...g.names].sort(),

        canonicalName: verified
          ? h?.canonicalName ||
            b?.canonicalName ||
            null
          : null,

        historicalName:
          h?.historicalName || null,

        identityVerified: verified,

        cycleClassificationVerified:
          classified,

        generalClassification:
          b?.identityVerified === true
            ? b.generalClassification
            : null,

        classificationForCycle:
          classified
            ? h.classificationForCycle
            : null,

        identityStatus,

        identitySource:
          b?.identityVerified === true
            ? 'fec_bulk_committee_record'
            : h?.identityVerified === true
              ? 'fec_individual_committee_record'
              : null,

        historicalLookupStatus:
          h?.status || 'not_resolved',

        recordCount: g.count,

        signedAmount: money(g.net),

        absoluteAmount: money(g.gross),

        attributionVerified: false,

        sourceUrl:
          `https://www.fec.gov/data/committee/${id}/`
      };
    });

    // ====================================
    // 7. PRESERVE UNRESOLVED CONTRIBUTIONS
    // ====================================

    const unresolved =
      classifications.get('unresolved') ||
      {net: 0, gross: 0};

    unresolved.net = safeAdd(
      unresolved.net,
      missingNet
    );

    unresolved.gross = safeAdd(
      unresolved.gross,
      missingGross
    );

    classifications.set(
      'unresolved',
      unresolved
    );

    // ====================================
    // 8. POST-ENRICHMENT FINANCIAL CONTROLS
    // ====================================

    const classificationTotals =
      [...classifications.values()].reduce(
        (acc, item) => ({
          net: safeAdd(acc.net, item.net),

          gross: safeAdd(
            acc.gross,
            item.gross
          )
        }),
        {net: 0, gross: 0}
      );

    if (

      safeAdd(groupedNet, missingNet)
        !== net ||

      safeAdd(groupedGross, missingGross)
        !== gross ||

      groupedCount + missingCount
        !== data.internalRecords.length ||

      classificationTotals.net !== net ||

      classificationTotals.gross !== gross

    ) {
      throw Error(
        'Post-enrichment financial control mismatch'
      );
    }

    const unattemptedBulkIds = ids.filter(
      id => !bulkAttemptedIds.has(id)
    );

    const missingForCycleIds = ids.filter(
      id =>
        bulkResolved.get(id)?.status
          === 'not_found_for_cycle' &&
        historicalResolved.get(id)
          ?.identityVerified !== true
    );

    const bulkUnresolvedIds = ids.filter(
      id =>
        bulkResolved.get(id)?.status
          === 'lookup_unresolved'
    );

    const lookupFailed =
      bulkLookupFailed ||
      historicalLookupFailed;

    const bulkRetrievalComplete =
      unattemptedBulkIds.length === 0 &&
      !bulkLookupFailed &&
      !bulkRateLimited;

    // ====================================
    // 9. FINAL LEDGER RESPONSE
    // ====================================

    return respond(200, {

      success: true,

      ledgerVersion: VERSION,

      committeeId,
      cycle,
      category,

      currency: 'USD',

      status: 'ledger_controls_matched',

      coverage,
      transactionCache,
      reconciliationRetrievedAt: data.retrievedAt,
      financialControl,

      ledger: {

        signedAmount: money(net),

        absoluteAmount: money(gross),

        recordCount:
          data.internalRecords.length,

        groupCount: ids.length,

        variance: 0,

        postEnrichmentControlMatch: true
      },

      identityCoverage: {

        basis: 'absolute_transaction_amount',

        reportedIdentifierPercent:
          pct(gross - missingGross, gross),

        verifiedIdentityPercent:
          pct(verifiedGross, gross),

        verifiedCycleClassificationPercent:
          pct(classifiedGross, gross),

        verifiedSignedAmount:
          money(verifiedNet),

        unverifiedSignedAmount:
          money(net - verifiedNet),

        verifiedAbsoluteAmount:
          money(verifiedGross),

        unverifiedAbsoluteAmount:
          money(gross - verifiedGross),

        classifiedSignedAmount:
          money(classifiedNet),

        unclassifiedSignedAmount:
          money(net - classifiedNet),

        classifiedAbsoluteAmount:
          money(classifiedGross),

        unclassifiedAbsoluteAmount:
          money(gross - classifiedGross),

        missingIdentifier: {

          recordCount: missingCount,

          signedAmount: money(missingNet),

          absoluteAmount: money(missingGross)
        },

        verifiedCommitteeCount:
          verifiedCount,

        historicallyClassifiedCommitteeCount:
          classifiedCount,

        identityBatchLimit:
          MAX_BULK_IDENTITIES,

        identityResponsesReceived:
          bulkResolved.size,

        lookupFailed
      },

      identityRetrieval: {

        bulk: {

          batchSize: BULK_BATCH_SIZE,

          maxConcurrentRequests: 2,

          maxIdentities:
            MAX_BULK_IDENTITIES,

          availableCommitteeIds:
            ids.length,

          selectedCommitteeIds:
            selectedBulkIds.length,

          attemptedCommitteeIds:
            bulkAttemptedIds.size,

          apiRequestsMade:
            bulkRequestsMade,

          successfulBatches:
            bulkDiagnostics.filter(
              x => x.responseIntegrityValid
                === true
            ).length,

          retrievalComplete:
            bulkRetrievalComplete,

          rateLimited:
            bulkRateLimited,

          retryAfter:
            bulkRetryAfter,

          budgetExhausted:
            bulkBudgetExhausted,

          lookupFailed:
            bulkLookupFailed,

          missingForCycleIds,

          unresolvedIds:
            bulkUnresolvedIds,

          unattemptedIds:
            unattemptedBulkIds,

          batchDiagnostics:
            bulkDiagnostics
        },

        historical: {

          priority:
            'absolute_contribution_amount_with_retry_cooldown',
          cachedClassifications: cachedHistoricalCount,
          candidateCount: historicalCandidates.length,
          pendingBeforeLookup: pending.length,
          cooldownEnabled: retryStore.enabled,
          coolingDownCount: cooling.size,
          newLookupCache: historicalNewCache,

          maxIdentities:
            MAX_HISTORICAL_IDENTITIES,

          selectedIds:
            selectedHistoricalIds,

          lookupAttempted:
            historicalLookupAttempted,

          responsesReceived:
            historicalResolved.size,

          verifiedClassifications:
            classifiedCount,

          lookupFailed:
            historicalLookupFailed,

          budgetExhausted:
            historicalBudgetExhausted,

          skippedDueToRateLimit:
            bulkRateLimited
        },

        persistentCacheEnabled: bulkCache.some(c => c.enabled) || historicalCache?.enabled === true,
        cache: {bulk: bulkCache, historical: historicalCache},

        lookupBudgetMs:
          LOOKUP_BUDGET_MS
      },

      contributors,

      classificationBreakdown:
        [...classifications].map(
          ([category, g]) => ({

            category,

            signedAmount: money(g.net),

            absoluteAmount: money(g.gross)
          })
        ),

      dataQuality: {

        financialControlMatch: true,

        postEnrichmentControlMatch: true,

        bulkIdentityResolutionPerformed:
          bulkRequestsMade > 0 || bulkCache.some(c => c.hits > 0),

        bulkIdentityRetrievalComplete:
          bulkRetrievalComplete,

        allReportedCommitteeIdentitiesVerified:
          ids.length > 0 &&
          verifiedCount === ids.length,

        historicalClassificationComplete:
          data.internalRecords.length > 0 &&
          missingCount === 0 &&
          classifiedCount === ids.length,

        transactionAttributionVerified: false,

        transactionAmendmentReconciliationComplete:
          false,

        contributorRankingsReady: false,

        independentExpendituresIncluded: false
      },

      complete: false,

      source: 'Federal Election Commission',

      sourceUrl: data.sourceUrl,

      durationMs: Date.now() - started,

      note:
        'Groups are reported committee identifiers, ' +
        'not verified original funding sources. ' +
        'General identities are resolved in bounded ' +
        'bulk batches. Historical classifications ' +
        'are verified separately and prioritized by ' +
        'absolute contribution amount. Financial ' +
        'control matching does not establish ' +
        'original funding attribution. ' +
        'No definitive contributor rankings.'
    });

  } catch (error) {

    return respond(502, {

      success: false,

      ledgerVersion: VERSION,

      error:
        'Unable to construct contributor ledger.',

      durationMs:
        Date.now() - started
    });
  }
};
