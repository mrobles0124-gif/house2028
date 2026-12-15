
const BASE_URL = "https://house2028.netlify.app";

const HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};

const MAX_PAGES = 10;
const PAGE_SIZE = 100;
const TIME_BUDGET_MS = 18000;

function respond(statusCode, data) {
  return {
    statusCode,
    headers: HEADERS,
    body: JSON.stringify(data)
  };
}

function currentCycle() {
  const year = new Date().getUTCFullYear();
  return year % 2 === 0 ? year : year + 1;
}

function dollars(cents) {
  return cents / 100;
}

function increment(object, key) {
  object[key] = (object[key] || 0) + 1;
}

exports.handler = async function (event) {
  const startedAt = Date.now();

  if (event.httpMethod !== "GET") {
    return respond(405, {
      success: false,
      error: "Method not allowed."
    });
  }

  const query = event.queryStringParameters || {};

  const committeeId = String(
    query.committeeId || ""
  ).trim().toUpperCase();

  const cycle = Number(
    query.cycle || currentCycle()
  );

  const category = String(
    query.category || "political"
  ).trim().toLowerCase();

  const maxPages = Number(
    query.maxPages || MAX_PAGES
  );

  // Validate inputs.

  if (!/^C\d{8}$/.test(committeeId)) {
    return respond(400, {
      success: false,
      error: "Invalid FEC committee identifier."
    });
  }

  if (
    !Number.isInteger(cycle) ||
    cycle < 1980 ||
    cycle > currentCycle() ||
    cycle % 2 !== 0
  ) {
    return respond(400, {
      success: false,
      error: "Invalid FEC reporting cycle."
    });
  }

  if (!["political", "party"].includes(category)) {
    return respond(400, {
      success: false,
      error: "Invalid contribution category.",
      allowedCategories: ["political", "party"]
    });
  }

  if (
    !Number.isInteger(maxPages) ||
    maxPages < 1 ||
    maxPages > MAX_PAGES
  ) {
    return respond(400, {
      success: false,
      error: "Invalid maximum page count.",
      allowedRange: {
        minimum: 1,
        maximum: MAX_PAGES
      }
    });
  }

  const sourceUrl =
    "https://www.fec.gov/data/receipts/?" +
    new URLSearchParams({
      committee_id: committeeId,
      two_year_transaction_period: String(cycle),
      line_number:
        category === "political"
          ? "F3-11C"
          : "F3-11B"
    });

  const records = [];
  const seenRecordIds = new Set();
  const seenCursors = new Set();
  const transactionGroups = new Map();
  const contributorGroups = new Map();

  const warnings = [];

  let cursor = null;
  let pagesFetched = 0;
  let rawRecordsFetched = 0;
  let duplicateRecords = 0;
  let missingRecordIds = 0;
  let totalReportedRecords = null;
  let countExact = false;
  let countChanged = false;
  let hasMore = true;
  let stopReason = null;

  // STEP 1: Retrieve classified transactions.

  while (hasMore && pagesFetched < maxPages) {
    const remainingTime =
      TIME_BUDGET_MS - (Date.now() - startedAt);

    if (remainingTime < 1000) {
      stopReason = "time_budget_reached";
      break;
    }

    const params = new URLSearchParams({
      committeeId,
      cycle: String(cycle),
      category,
      pageSize: String(PAGE_SIZE)
    });

    if (cursor) {
      params.set("lastIndex", cursor.lastIndex);

      if (cursor.lastReceiptDate) {
        params.set(
          "lastReceiptDate",
          cursor.lastReceiptDate
        );
      }

      if (cursor.sortNullOnly) {
        params.set("sortNullOnly", "true");
      }
    }

    try {
      const response = await fetch(
        `${BASE_URL}/.netlify/functions/` +
        `fec-political-contributions?${params}`,
        {
          headers: {
            Accept: "application/json"
          },
          signal: AbortSignal.timeout(
            Math.min(remainingTime, 12000)
          )
        }
      );

      const data = await response.json();

      if (
        !response.ok ||
        !data.success ||
        !Array.isArray(data.transactions) ||
        !data.pagination ||
        data.dataQuality?.classified !== true ||
        data.committeeId !== committeeId ||
        data.cycle !== cycle ||
        data.category !== category
      ) {
        throw new Error(
          "Invalid classified transaction response."
        );
      }

      pagesFetched++;

      const reportedCount =
        data.pagination.totalReportedRecords ?? null;

      if (pagesFetched === 1) {
        totalReportedRecords = reportedCount;
        countExact =
          data.pagination.isCountExact === true;
      } else {
        if (reportedCount !== totalReportedRecords) {
          countChanged = true;
        }

        countExact =
          countExact &&
          data.pagination.isCountExact === true;
      }

      // STEP 2: Deduplicate exact record IDs.

      for (const transaction of data.transactions) {
        rawRecordsFetched++;

        const recordId = transaction.recordId;

        if (!recordId) {
          missingRecordIds++;
          records.push(transaction);
          continue;
        }

        if (seenRecordIds.has(recordId)) {
          duplicateRecords++;
          continue;
        }

        seenRecordIds.add(recordId);
        records.push(transaction);
      }

      if (data.pagination.repeatedCursor) {
        stopReason = "repeated_cursor";
        break;
      }

      hasMore = data.pagination.hasMore === true;

      if (!hasMore) {
        cursor = null;
        stopReason = "pagination_exhausted";
        break;
      }

      const nextCursor = data.pagination.nextCursor;

      if (!nextCursor || !nextCursor.lastIndex) {
        stopReason = "missing_pagination_cursor";
        break;
      }

      const cursorKey = JSON.stringify([
        nextCursor.lastIndex,
        nextCursor.lastReceiptDate,
        nextCursor.sortNullOnly
      ]);

      if (seenCursors.has(cursorKey)) {
        stopReason = "repeated_cursor";
        break;
      }

      seenCursors.add(cursorKey);
      cursor = nextCursor;

    } catch (error) {
      stopReason = "upstream_request_failed";

      warnings.push(
        "A classified transaction request failed."
      );

      break;
    }
  }

  if (!stopReason && hasMore) {
    stopReason = "page_limit_reached";
  }

  if (pagesFetched === 0) {
    return respond(502, {
      success: false,
      error: "Unable to retrieve classified transactions.",
      stopReason,
      retryable: true,
      sourceUrl,
      durationMs: Date.now() - startedAt
    });
  }

  // STEP 3: Identify possible transaction conflicts.
  //
  // Repeated transaction IDs are flagged, not
  // automatically resolved using filing numbers.

  for (const transaction of records) {
    if (!transaction.transactionId) {
      continue;
    }

    const key =
      `${transaction.recipientCommitteeId || committeeId}:` +
      transaction.transactionId;

    if (!transactionGroups.has(key)) {
      transactionGroups.set(key, []);
    }

    transactionGroups.get(key).push(transaction);
  }

  const conflictingTransactionKeys = new Set();

  for (const [key, group] of transactionGroups) {
    if (group.length > 1) {
      conflictingTransactionKeys.add(key);
    }
  }

  // STEP 4: Initialize reconciliation statistics.

  const reconciliation = {
    uniqueRecords: records.length,
    exactDuplicatesRemoved: duplicateRecords,
    missingRecordIds,
    conflictingTransactionGroups:
      conflictingTransactionKeys.size,
    conflictingTransactionRecords: 0,
    missingTransactionIds: 0,
    memoEntries: 0,
    amendedFilingEntries: 0,
    inKindEntries: 0,
    negativeEntries: 0,
    reviewRequiredRecords: 0,
    preliminaryIncludedRecords: 0,
    preliminaryExcludedRecords: 0,
    exclusionReasons: {}
  };

  let totalCents = 0;
  let inKindCents = 0;
  let notFlaggedInKindCents = 0;
  let reviewRequiredIncludedRecords = 0;

  // STEP 5: Apply preliminary aggregation rules.

  for (const transaction of records) {
    const classification =
      transaction.classification || {};

    const reasons = new Set(
      classification.exclusionReasons || []
    );

    const transactionKey =
      `${transaction.recipientCommitteeId || committeeId}:` +
      transaction.transactionId;

    if (classification.isMemoEntry) {
      reconciliation.memoEntries++;
    }

    if (classification.isAmendedFiling) {
      reconciliation.amendedFilingEntries++;
    }

    if (classification.isInKind) {
      reconciliation.inKindEntries++;
    }

    if (classification.isNegative) {
      reconciliation.negativeEntries++;
    }

    if (classification.requiresReview) {
      reconciliation.reviewRequiredRecords++;
    }

    if (!transaction.recordId) {
      reasons.add("missing_record_id");
    }

    if (!transaction.transactionId) {
      reconciliation.missingTransactionIds++;
      reasons.add("missing_transaction_id");
    }

    if (
      transaction.transactionId &&
      conflictingTransactionKeys.has(transactionKey)
    ) {
      reconciliation.conflictingTransactionRecords++;
      reasons.add("unresolved_transaction_conflict");
    }

    if (
      transaction.recipientCommitteeId !== committeeId
    ) {
      reasons.add("recipient_committee_mismatch");
    }

    if (transaction.reportingCycle !== cycle) {
      reasons.add("reporting_cycle_mismatch");
    }

    if (
      !transaction.contributorCommitteeId ||
      !/^C\d{8}$/.test(
        transaction.contributorCommitteeId
      )
    ) {
      reasons.add("missing_or_invalid_contributor_id");
    }

    if (
      classification.aggregationEligible !== true
    ) {
      reasons.add("classification_not_eligible");
    }

    const amount = transaction.contributionAmount;

    if (
      typeof amount !== "number" ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      !Number.isSafeInteger(Math.round(amount * 100))
    ) {
      reasons.add("invalid_or_nonpositive_amount");
    }

    const expectedReceiptCategory =
      category === "political"
        ? "political_committee_contribution"
        : "party_contribution";

    if (
      classification.receiptCategory !==
      expectedReceiptCategory
    ) {
      reasons.add("receipt_category_mismatch");
    }

    if (reasons.size > 0) {
      reconciliation.preliminaryExcludedRecords++;

      for (const reason of reasons) {
        increment(
          reconciliation.exclusionReasons,
          reason
        );
      }

      continue;
    }

    // STEP 6: Group by reported FEC committee ID.

    const contributorId =
      transaction.contributorCommitteeId;

    if (!contributorGroups.has(contributorId)) {
      contributorGroups.set(contributorId, {
        committeeId: contributorId,
        reportedNames: new Set(),
        reportedTypes: new Set(),
        totalCents: 0,
        inKindCents: 0,
        notFlaggedInKindCents: 0,
        recordCount: 0,
        reviewRequiredRecords: 0,
        amendedFilingRecords: 0,
        earliestDate: null,
        latestDate: null
      });
    }

    const contributor =
      contributorGroups.get(contributorId);

    if (transaction.contributorName) {
      contributor.reportedNames.add(
        transaction.contributorName
      );
    }

    if (transaction.contributorType) {
      contributor.reportedTypes.add(
        transaction.contributorType
      );
    }

    const cents = Math.round(amount * 100);

    contributor.totalCents += cents;
    contributor.recordCount++;

    totalCents += cents;

    reconciliation.preliminaryIncludedRecords++;

    if (classification.isInKind) {
      contributor.inKindCents += cents;
      inKindCents += cents;
    } else {
      contributor.notFlaggedInKindCents += cents;
      notFlaggedInKindCents += cents;
    }

    if (classification.requiresReview) {
      contributor.reviewRequiredRecords++;
      reviewRequiredIncludedRecords++;
    }

    if (classification.isAmendedFiling) {
      contributor.amendedFilingRecords++;
    }

    const date = transaction.contributionDate;

    if (date) {
      if (
        !contributor.earliestDate ||
        date < contributor.earliestDate
      ) {
        contributor.earliestDate = date;
      }

      if (
        !contributor.latestDate ||
        date > contributor.latestDate
      ) {
        contributor.latestDate = date;
      }
    }
  }

  // STEP 7: Format preliminary contributor summaries.
  //
  // Alphabetical committee-ID ordering is intentional.
  // Definitive financial rankings are not yet enabled.

  const contributors = Array.from(
    contributorGroups.values()
  ).map((item) => ({
    committeeId: item.committeeId,

    reportedNames: Array.from(
      item.reportedNames
    ).sort(),

    reportedTypes: Array.from(
      item.reportedTypes
    ).sort(),

    preliminaryAmount: dollars(
      item.totalCents
    ),

    identifiedInKindAmount: dollars(
      item.inKindCents
    ),

    amountNotFlaggedInKind: dollars(
      item.notFlaggedInKindCents
    ),

    includedRecordCount: item.recordCount,

    reviewRequiredRecords:
      item.reviewRequiredRecords,

    amendedFilingRecords:
      item.amendedFilingRecords,

    earliestContributionDate:
      item.earliestDate,

    latestContributionDate:
      item.latestDate,

    identityVerified: false,

    finalTotal: null,

    fecUrl:
      `https://www.fec.gov/data/committee/` +
      `${item.committeeId}/`
  })).sort((a, b) =>
    a.committeeId.localeCompare(b.committeeId)
  );

  // STEP 8: Evaluate retrieval coverage.

  const paginationExhausted =
    stopReason === "pagination_exhausted";

  const countMatches =
    countExact &&
    totalReportedRecords !== null &&
    rawRecordsFetched === totalReportedRecords;

  const retrievalComplete =
    paginationExhausted &&
    countMatches &&
    !countChanged &&
    duplicateRecords === 0 &&
    missingRecordIds === 0;

  const coveragePercent =
    countExact &&
    totalReportedRecords !== null &&
    totalReportedRecords > 0 &&
    !countChanged
      ? Number(
          (
            seenRecordIds.size /
            totalReportedRecords * 100
          ).toFixed(2)
        )
      : null;

  if (!retrievalComplete) {
    warnings.push(
      "Full retrieval coverage has not been established."
    );
  }

  if (countChanged) {
    warnings.push(
      "The reported record count changed during retrieval."
    );
  }

  if (conflictingTransactionKeys.size > 0) {
    warnings.push(
      "Repeated transaction identifiers require reconciliation."
    );
  }

  warnings.push(
    "Amended filings have not been fully reconciled."
  );

  warnings.push(
    "Preliminary amounts exclude negative and other " +
    "ineligible records and are not net contribution totals."
  );

  warnings.push(
    "Contributor identities have not been independently verified."
  );

  // STEP 9: Return auditable results.

  return respond(200, {
    success: true,

    committeeId,
    cycle,
    category,
    currency: "USD",

    aggregationVersion: "1.0.0",

    status: "preliminary",

    contributors,

    contributorCount: contributors.length,

    totals: {
      preliminaryIncludedAmount:
        dollars(totalCents),

      identifiedInKindAmount:
        dollars(inKindCents),

      amountNotFlaggedInKind:
        dollars(notFlaggedInKindCents),

      includedRecords:
        reconciliation.preliminaryIncludedRecords,

      reviewRequiredIncludedRecords,

      finalContributionTotal: null
    },

    retrieval: {
      pagesFetched,
      maxPages,
      pageSize: PAGE_SIZE,
      totalReportedRecords,
      isCountExact: countExact,
      rawRecordsFetched,
      uniqueIdentifiedRecords: seenRecordIds.size,
      coveragePercent,
      paginationExhausted,
      countMatches,
      countChanged,
      retrievalComplete,
      stopReason
    },

    reconciliation,

    dataQuality: {
      classified: true,
      preliminaryAggregationPerformed: true,
      exactRecordDeduplicationPerformed: true,
      transactionConflictDetectionPerformed: true,
      amendmentReconciliationComplete: false,
      contributorIdentityVerified: false,
      finalAggregationReady: false,
      ranked: false,
      concentrationMetricsCalculated: false,
      independentExpendituresIncluded: false
    },

    complete: false,

    warnings,

    source: "Federal Election Commission",

    sourceUrl,

    retrievedAt: new Date().toISOString(),

    durationMs: Date.now() - startedAt,

    note:
      "Amounts are preliminary sums of eligible retrieved " +
      "records grouped by reported contributor committee ID. " +
      "They are not verified contributor totals, net " +
      "contributions, or definitive rankings. Records from " +
      "amended filings may be included pending reconciliation. " +
      "Amounts not flagged as in-kind are not necessarily " +
      "verified cash contributions. Independent expenditures " +
      "are not included."
  });
};
