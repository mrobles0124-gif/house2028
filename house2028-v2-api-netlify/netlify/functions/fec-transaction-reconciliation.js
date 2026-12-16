
const FEC_BASE = "https://api.open.fec.gov/v1";

const HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};

const MAX_PAGES = 15;
const PAGE_SIZE = 100;
const TIME_BUDGET_MS = 22000;

const CATEGORIES = {
  political: {
    line: "F3-11C",
    shortLine: "11C",
    control: "politicalCommitteeContributions",
    label: "Political committee contributions"
  },
  party: {
    line: "F3-11B",
    shortLine: "11B",
    control: "politicalPartyContributions",
    label: "Political party contributions"
  }
};

function respond(statusCode, data) {
  return {
    statusCode,
    headers: HEADERS,
    body: JSON.stringify(data)
  };
}

function clean(value) {
  if (value === null || value === undefined) {
    return null;
  }

  return String(value).trim() || null;
}

function cents(value) {
  if (
    value === null ||
    value === undefined ||
    value === ""
  ) {
    return null;
  }

  const number = Number(value);

  if (!Number.isFinite(number)) {
    return null;
  }

  const result = Math.round(number * 100);

  return Number.isSafeInteger(result)
    ? result
    : null;
}

function dollars(value) {
  return value === null ? null : value / 100;
}

function currentCycle() {
  const year = new Date().getUTCFullYear();

  return year % 2 === 0 ? year : year + 1;
}

function dateOnly(value) {
  const text = clean(value);

  if (!text) return null;

  const date = text.slice(0, 10);

  return /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? date
    : null;
}

function increment(object, key) {
  object[key] = (object[key] || 0) + 1;
}

async function getFilingControls(event) {
  const filingFunction = require(
    "./fec-filing-reconciliation.js"
  );

  const response = await filingFunction.handler({
    ...event,
    httpMethod: "GET"
  });

  const data = JSON.parse(response.body);

  if (
    response.statusCode !== 200 ||
    !data.success
  ) {
    throw new Error(
      "Filing reconciliation unavailable."
    );
  }

  return data;
}

async function reconcile(event, includeInternalRecords = false) {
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
      error: "Invalid reporting cycle."
    });
  }

  if (
    !Object.prototype.hasOwnProperty.call(
      CATEGORIES,
      category
    )
  ) {
    return respond(400, {
      success: false,
      error: "Invalid contribution category.",
      allowedCategories: Object.keys(CATEGORIES)
    });
  }

  const apiKey = process.env.FEC_API_KEY;

  if (!apiKey) {
    return respond(500, {
      success: false,
      error: "FEC API key is not configured."
    });
  }

  const config = CATEGORIES[category];

  const sourceUrl =
    `https://www.fec.gov/data/receipts/` +
    `?committee_id=${committeeId}` +
    `&two_year_transaction_period=${cycle}` +
    `&line_number=${config.line}`;

  try {
    // STEP 1:
    // Retrieve reconciled financial reports.

    const filing = await getFilingControls(event);

    const reports = Array.isArray(
      filing.latestReports
    )
      ? filing.latestReports
      : [];

    const transactionCoverageDate = dateOnly(
      filing.coverage?.transactionCoverageDate
    );

    const financialCoverageDate = dateOnly(
      filing.coverage?.reportCoverageEnd
    );

    const reportControlsReconciled =
      filing.dataQuality
        ?.reportControlsReconciled === true;

    if (
      reports.length === 0 ||
      !transactionCoverageDate ||
      !reportControlsReconciled
    ) {
      return respond(200, {
        success: true,
        committeeId,
        cycle,
        category,
        status: "controls_unavailable",
        reconciliationVersion: "1.0.1",
        expectedAmount: null,
        observedAmount: null,
        variance: null,
        complete: false,
        contributorRankingsReady: false,
        source: "Federal Election Commission",
        sourceUrl,
        retrievedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
        note:
          "Reconciled financial controls or " +
          "transaction coverage are unavailable."
      });
    }

    // STEP 2:
    // Establish coverage-adjusted controls.

    const includedReports = reports.filter(
      (report) =>
        dateOnly(report.coverageEndDate) &&
        dateOnly(report.coverageEndDate) <=
          transactionCoverageDate
    );

    const excludedReports = reports.filter(
      (report) =>
        !includedReports.includes(report)
    );

    const partialPeriodReports =
      excludedReports.filter((report) => {
        const start = dateOnly(
          report.coverageStartDate
        );

        const end = dateOnly(
          report.coverageEndDate
        );

        return (
          start &&
          end &&
          start <= transactionCoverageDate &&
          end > transactionCoverageDate
        );
      });

    const controlByFile = new Map();
    const supersededFiles = new Set();

    let expectedCents = 0;
    let missingControlAmounts = 0;
    let invalidReportFiles = 0;

    for (const report of includedReports) {
      const fileNumber = clean(
        report.fileNumber
      );

      const amount = cents(
        report.amounts?.[config.control]
      );

      if (amount === null) {
        missingControlAmounts++;
      } else {
        expectedCents += amount;
      }

      if (
        !fileNumber ||
        controlByFile.has(fileNumber)
      ) {
        invalidReportFiles++;
        continue;
      }

      controlByFile.set(fileNumber, {
        fileNumber,
        reportType: report.reportType,
        coverageStartDate:
          report.coverageStartDate,
        coverageEndDate:
          report.coverageEndDate,
        expectedCents: amount,
        observedCents: 0,
        includedRecords: 0,
        memoRecords: 0,
        negativeRecords: 0,
        missingAmounts: 0,
        sourceUrl: report.sourceUrl
      });

      const chain = Array.isArray(
        report.amendmentChain
      )
        ? report.amendmentChain
        : [];

      for (const previous of chain) {
        const previousFile = clean(previous);

        if (
          previousFile &&
          previousFile !== fileNumber
        ) {
          supersededFiles.add(previousFile);
        }
      }
    }

    const controlCoverageEnd =
      includedReports
        .map((report) =>
          dateOnly(report.coverageEndDate)
        )
        .filter(Boolean)
        .sort()
        .pop() || null;

    const controlsAvailable =
      includedReports.length > 0 &&
      missingControlAmounts === 0 &&
      invalidReportFiles === 0;

    const coverageAligned =
      controlsAvailable &&
      partialPeriodReports.length === 0 &&
      controlCoverageEnd ===
        transactionCoverageDate;

    // STEP 3:
    // Retrieve Schedule A transactions.

    const records = [];

    const seenCursors = new Set();

    let cursor = null;
    let pagesFetched = 0;
    let totalReportedRecords = null;
    let countChanged = false;
    let isCountExact = null;
    let paginationExhausted = false;
    let stopReason = "max_pages_reached";
    let upstreamError = null;
    let retryAttempts = 0;

    while (pagesFetched < MAX_PAGES) {
      const remaining =
        TIME_BUDGET_MS -
        (Date.now() - startedAt);

      if (remaining < 1500) {
        stopReason = "time_budget_reached";
        break;
      }

      const params = new URLSearchParams({
        api_key: apiKey,
        committee_id: committeeId,
        two_year_transaction_period:
          String(cycle),
        line_number: config.line,
        per_page: String(PAGE_SIZE),
        sort: "-contribution_receipt_date",
        sort_nulls_last: "true"
      });

      if (cursor) {
        params.set(
          "last_index",
          cursor.lastIndex
        );

        if (cursor.lastReceiptDate) {
          params.set(
            "last_contribution_receipt_date",
            cursor.lastReceiptDate
          );
        }

        if (cursor.sortNullOnly) {
          params.set("sort_null_only", "true");
        }
      }

      let data;

      for (let attempt=0; attempt<2; attempt++) {
        const left=TIME_BUDGET_MS-(Date.now()-startedAt);
        if(left<1500){stopReason="time_budget_reached";break;}
        let retryable=true;
        try {
          const response=await fetch(`${FEC_BASE}/schedules/schedule_a/?${params}`, {headers:{Accept:"application/json"},signal:AbortSignal.timeout(Math.min(10000,left-500))});
          if(response.ok){data=await response.json();upstreamError=null;break;}
          upstreamError=`FEC returned HTTP ${response.status}`;
          retryable=[408,500,502,503,504].includes(response.status) && !response.headers.get('retry-after');
        } catch {upstreamError="Transaction retrieval failed or timed out.";}
        stopReason="upstream_error";
        if(!retryable||attempt===1||TIME_BUDGET_MS-(Date.now()-startedAt)<2000)break;
        retryAttempts++;await new Promise(resolve=>setTimeout(resolve,250));
      }
      if(!data)break;

      if (!Array.isArray(data.results)) {
        stopReason = "invalid_upstream_response";
        break;
      }

      pagesFetched++;

      const pagination = data.pagination || {};

      const reportedCount =
        pagination.count === null ||
        pagination.count === undefined
          ? null
          : Number(pagination.count);

      if (pagesFetched === 1) {
        totalReportedRecords =
          Number.isSafeInteger(reportedCount) &&
          reportedCount >= 0
            ? reportedCount
            : null;

        isCountExact =
          pagination.is_count_exact ?? null;

      } else {
        if (
          totalReportedRecords !== reportedCount
        ) {
          countChanged = true;
        }

        if (
          pagination.is_count_exact !== true
        ) {
          isCountExact = false;
        }
      }

      records.push(...data.results);

      if (data.results.length === 0) {
        paginationExhausted = true;
        stopReason = "pagination_exhausted";
        break;
      }

      const last = pagination.last_indexes || {};

      const nextIndex = clean(last.last_index);

      const nextDate = dateOnly(
        last.last_contribution_receipt_date
      );

      const nextNullOnly =
        last.sort_null_only === true ||
        String(last.sort_null_only)
          .toLowerCase() === "true";

      if (
        !nextIndex ||
        (!nextDate && !nextNullOnly)
      ) {
        if (
          isCountExact === true &&
          totalReportedRecords === records.length
        ) {
          paginationExhausted = true;
          stopReason = "pagination_exhausted";
        } else {
          stopReason = "cursor_unavailable";
        }

        break;
      }

      const cursorKey = JSON.stringify([
        nextIndex,
        nextDate,
        nextNullOnly
      ]);

      if (seenCursors.has(cursorKey)) {
        stopReason = "repeated_cursor";
        break;
      }

      seenCursors.add(cursorKey);

      cursor = {
        lastIndex: nextIndex,
        lastReceiptDate:
          nextNullOnly ? null : nextDate,
        sortNullOnly: nextNullOnly
      };
    }

    // STEP 4:
    // Deduplicate records and detect conflicts.

    const uniqueRecords = new Map();
    const conflictingRecordIds = new Set();

    let exactDuplicatesRemoved = 0;
    let missingRecordIds = 0;

    for (const record of records) {
      const recordId = clean(record.sub_id);

      if (!recordId) {
        missingRecordIds++;
        continue;
      }

      if (uniqueRecords.has(recordId)) {
        const previous =
          uniqueRecords.get(recordId);

        if (
          JSON.stringify(previous) ===
          JSON.stringify(record)
        ) {
          exactDuplicatesRemoved++;
        } else {
          conflictingRecordIds.add(recordId);
        }

        continue;
      }

      uniqueRecords.set(recordId, record);
    }

    const countMatches =
      isCountExact === true &&
      totalReportedRecords !== null &&
      totalReportedRecords ===
        uniqueRecords.size;

    const retrievalComplete =
      paginationExhausted &&
      countMatches &&
      !countChanged &&
      missingRecordIds === 0 &&
      conflictingRecordIds.size === 0;

    // STEP 5:
    // Match transactions to latest filings.

    const exceptions = {};
    const unmatchedFileNumbers = new Set();

    const exceptionSamples = [];

    let observedCents = 0;
    let includedRecords = 0;
    let excludedRecords = 0;
    let memoRecords = 0;
    let negativeRecords = 0;
    let supersededRecords = 0;
    let outsideCoverageRecords = 0;
    let unknownFileRecords = 0;
    let missingAmounts = 0;

    const eligibleTransactions = [];

    const transactionGroups = new Map();

    const excludedReportFiles = new Set(
      excludedReports
        .map((report) => clean(report.fileNumber))
        .filter(Boolean)
    );

    function exclude(record, reason) {
      excludedRecords++;
      increment(exceptions, reason);

      if (exceptionSamples.length < 25) {
        exceptionSamples.push({
          reason,
          recordId: clean(record.sub_id),
          transactionId: clean(
            record.transaction_id
          ),
          fileNumber: clean(record.file_number),
          contributorName: clean(
            record.contributor_name
          ),
          amount: dollars(
            cents(record.contribution_receipt_amount)
          ),
          receiptDate: dateOnly(
            record.contribution_receipt_date
          ),
          memoCode: clean(record.memo_code)
        });
      }
    }

    for (const [recordId, record] of uniqueRecords) {
      if (conflictingRecordIds.has(recordId)) {
        exclude(record, "conflicting_record_id");
        continue;
      }

      const fileNumber = clean(
        record.file_number
      );

      const transactionId = clean(
        record.transaction_id
      );

      const recipient = clean(
        record.committee_id
      );

      const line = String(
        record.line_number || ""
      ).trim().toUpperCase();

      if (recipient !== committeeId) {
        exclude(record, "recipient_mismatch");
        continue;
      }

      if (
        line !== config.shortLine &&
        line !== config.line
      ) {
        exclude(record, "reporting_line_mismatch");
        continue;
      }

      if (supersededFiles.has(fileNumber)) {
        supersededRecords++;

        exclude(record, "superseded_filing");
        continue;
      }

      if (excludedReportFiles.has(fileNumber)) {
        outsideCoverageRecords++;

        exclude(record, "outside_control_coverage");
        continue;
      }

      const control =
        controlByFile.get(fileNumber);

      if (!control) {
        unknownFileRecords++;

        unmatchedFileNumbers.add(
          fileNumber || "missing"
        );

        exclude(record, "unmatched_filing");
        continue;
      }

      const memoCode = String(
        record.memo_code || ""
      ).trim().toUpperCase();

      if (memoCode === "X") {
        memoRecords++;
        control.memoRecords++;

        exclude(record, "memo_entry");
        continue;
      }

      const amount = cents(
        record.contribution_receipt_amount
      );

      if (amount === null) {
        missingAmounts++;
        control.missingAmounts++;

        exclude(record, "missing_amount");
        continue;
      }

      if (!transactionId) {
        exclude(record, "missing_transaction_id");
        continue;
      }

      const groupKey = JSON.stringify([
        fileNumber,
        transactionId
      ]);

      if (!transactionGroups.has(groupKey)) {
        transactionGroups.set(groupKey, []);
      }

      transactionGroups.get(groupKey).push({
        record,
        control,
        amount
      });
    }

    // STEP 6:
    // Prevent ambiguous transaction IDs from
    // being counted more than once.

    let conflictingTransactionGroups = 0;

    for (const group of transactionGroups.values()) {
      if (group.length !== 1) {
        conflictingTransactionGroups++;

        for (const item of group) {
          exclude(
            item.record,
            "ambiguous_transaction_group"
          );
        }

        continue;
      }

      const {
        record,
        control,
        amount
      } = group[0];

      if (amount < 0) {
        negativeRecords++;
        control.negativeRecords++;
      }

      // Negative adjustments are preserved
      // for financial control reconciliation.

      observedCents += amount;
      control.observedCents += amount;

      includedRecords++;
      control.includedRecords++;

      eligibleTransactions.push({
        recordId: clean(record.sub_id),
        transactionId: clean(
          record.transaction_id
        ),
        fileNumber: control.fileNumber,
        contributorName: clean(
          record.contributor_name
        ),
        contributorCommitteeId: clean(
          record.contributor_id
        ),
        amount: dollars(amount),
        receiptDate: dateOnly(
          record.contribution_receipt_date
        )
      });
    }

    // STEP 7:
    // Compare observed amounts with controls.

    const reportComparisons = Array.from(
      controlByFile.values()
    ).map((control) => {
      const variance =
        control.expectedCents === null
          ? null
          : control.observedCents -
            control.expectedCents;

      return {
        fileNumber: control.fileNumber,
        reportType: control.reportType,
        coverageStartDate:
          control.coverageStartDate,
        coverageEndDate:
          control.coverageEndDate,
        expectedAmount: dollars(
          control.expectedCents
        ),
        observedAmount: dollars(
          control.observedCents
        ),
        variance: dollars(variance),
        exactMatch:
          variance === null
            ? null
            : variance === 0,
        includedRecords:
          control.includedRecords,
        memoRecords: control.memoRecords,
        negativeRecords:
          control.negativeRecords,
        missingAmounts:
          control.missingAmounts,
        sourceUrl: control.sourceUrl
      };
    });

    const varianceCents =
      controlsAvailable
        ? observedCents - expectedCents
        : null;

    const allReportControlsMatch =
      reportComparisons.length > 0 &&
      reportComparisons.every(
        (report) => report.exactMatch === true
      );

    const unexplainedExceptions =
      unknownFileRecords +
      missingAmounts +
      missingRecordIds +
      conflictingRecordIds.size +
      conflictingTransactionGroups +
      (exceptions.recipient_mismatch || 0) +
      (exceptions.reporting_line_mismatch || 0) +
      (exceptions.missing_transaction_id || 0);

    const financialControlMatch =
      retrievalComplete &&
      coverageAligned &&
      varianceCents === 0 &&
      allReportControlsMatch &&
      unexplainedExceptions === 0;

    let status = "variance_detected";

    if (!controlsAvailable) {
      status = "controls_unavailable";
    } else if (!retrievalComplete) {
      status = "retrieval_incomplete";
    } else if (!coverageAligned) {
      status = "coverage_mismatch";
    } else if (financialControlMatch) {
      status = "transaction_controls_matched";
    } else if (unexplainedExceptions > 0) {
      status = "exceptions_require_review";
    }

    const warnings = [];

    if (!retrievalComplete) {
      warnings.push(
        "Complete transaction retrieval has not been established."
      );
    }

    if (!coverageAligned) {
      warnings.push(
        "Transaction and report control coverage do not align."
      );
    }

    if (unknownFileRecords > 0) {
      warnings.push(
        "Some transactions could not be matched to selected filings."
      );
    }

    if (
      varianceCents !== null &&
      varianceCents !== 0
    ) {
      warnings.push(
        "Observed transaction amounts differ from report-derived controls."
      );
    }

    warnings.push(
      "Matching financial controls does not independently establish contributor identity, correct earmark attribution or complete transaction amendment reconciliation."
    );

    return respond(200, {
      success: true,
      committeeId,
      cycle,
      category,
      categoryLabel: config.label,
      currency: "USD",
      reconciliationVersion: "1.0.1",
      status,

      coverage: {
        transactionCoverageDate,
        financialCoverageDate,
        controlCoverageEnd,
        coverageAligned,
        includedReportCount:
          includedReports.length,
        excludedReportCount:
          excludedReports.length,
        partialPeriodReportCount:
          partialPeriodReports.length
      },

      financialControl: {
        expectedAmount:
          controlsAvailable
            ? dollars(expectedCents)
            : null,

        observedAmount:
          dollars(observedCents),

        variance:
          dollars(varianceCents),

        exactMatch:
          varianceCents === null
            ? null
            : varianceCents === 0,

        allReportControlsMatch,

        financialControlMatch
      },

      retrieval: {
        pagesFetched,
        maxPages: MAX_PAGES,
        pageSize: PAGE_SIZE,
        totalReportedRecords,
        isCountExact,
        rawRecordsFetched: records.length,
        uniqueIdentifiedRecords:
          uniqueRecords.size,
        countMatches,
        countChanged,
        paginationExhausted,
        retrievalComplete,
        stopReason,
        upstreamError,
        retryAttempts
      },

      reconciliation: {
        includedRecords,
        excludedRecords,
        exactDuplicatesRemoved,
        missingRecordIds,
        conflictingRecordIds:
          conflictingRecordIds.size,
        conflictingTransactionGroups,
        memoRecords,
        negativeRecords,
        supersededRecords,
        outsideCoverageRecords,
        unknownFileRecords,
        missingAmounts,
        missingControlAmounts,
        invalidReportFiles,
        unexplainedExceptions,
        unmatchedFileNumbers:
          Array.from(unmatchedFileNumbers),
        exceptionReasonCounts: exceptions
      },

      reportComparisons,

      exceptionSamples,

      transactionSamples:
        eligibleTransactions.slice(0, 10),

      ...(includeInternalRecords ? { internalRecords: eligibleTransactions } : {}),

      dataQuality: {
        reportControlsReconciled,
        coverageAdjustedControls:
          controlsAvailable,
        exactRecordDeduplicationPerformed: true,
        latestFilingMatchingPerformed: true,
        financialControlMatch,
        transactionAmendmentReconciliationComplete:
          false,
        contributorIdentityVerified: false,
        contributorRankingsReady: false,
        independentExpendituresIncluded: false
      },

      complete: false,

      warnings,

      source: "Federal Election Commission",

      sourceUrl,

      retrievedAt: new Date().toISOString(),

      durationMs: Date.now() - startedAt,

      note:
        "This diagnostic compares signed, non-memo Schedule A receipt amounts associated with selected latest filings against coverage-adjusted financial report controls. A matching amount is not proof of complete transaction reconciliation or verified contributor attribution. No definitive contributor rankings are calculated."
    });

  } catch (error) {
    return respond(502, {
      success: false,
      error:
        "Unable to reconcile FEC transactions.",
      retryable: true,
      source: "Federal Election Commission",
      sourceUrl,
      durationMs: Date.now() - startedAt
    });
  }
};

exports.handler = event => reconcile(event, false);
exports.reconcileInternal = event => reconcile(event, true);
