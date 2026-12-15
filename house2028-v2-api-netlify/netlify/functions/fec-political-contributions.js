const FEC_BASE = "https://api.open.fec.gov/v1";

const HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};

const CATEGORIES = {
  all: {
    label: "Political committee receipts",
    contributorType: "committee",
    lineNumber: null
  },
  political: {
    label: "Other political committee contributions",
    contributorType: null,
    lineNumber: "F3-11C"
  },
  party: {
    label: "Political party contributions",
    contributorType: null,
    lineNumber: "F3-11B"
  },
  transfers: {
    label: "Transfers from other authorized committees",
    contributorType: null,
    lineNumber: "F3-12"
  },
  other: {
    label: "Other receipts",
    contributorType: null,
    lineNumber: "F3-15"
  }
};

function respond(statusCode, data) {
  return {
    statusCode,
    headers: HEADERS,
    body: JSON.stringify(data)
  };
}

function cleanText(value) {
  if (value === null || value === undefined) {
    return null;
  }

  return String(value).trim() || null;
}

function cleanNumber(value) {
  if (
    value === null ||
    value === undefined ||
    value === ""
  ) {
    return null;
  }

  const number = Number(value);

  return Number.isFinite(number) ? number : null;
}

function currentCycle() {
  const year = new Date().getUTCFullYear();

  return year % 2 === 0 ? year : year + 1;
}

function classifyReceipt(item) {
  const form = (
    cleanText(item.filing_form) || ""
  ).toUpperCase();

  const line = (
    cleanText(item.line_number) || ""
  ).toUpperCase();

  const normalizedLine = line.replace(/^F3-/, "");

  if (form !== "F3") {
    return "unclassified";
  }

  switch (normalizedLine) {
    case "11AI":
    case "11A(I)":
      return "individual_contribution";

    case "11B":
      return "party_contribution";

    case "11C":
      return "political_committee_contribution";

    case "11D":
      return "candidate_contribution";

    case "12":
      return "authorized_committee_transfer";

    case "13A":
    case "13B":
      return "loan";

    case "14":
      return "operating_expenditure_offset";

    case "15":
      return "other_receipt";

    default:
      return "unclassified";
  }
}

function classifyContributor(entityType) {
  switch ((entityType || "").toUpperCase()) {
    case "PAC":
      return "reported_pac";

    case "PTY":
      return "political_party";

    case "CCM":
      return "candidate_committee";

    case "IND":
      return "individual";

    case "ORG":
      return "organization";

    case "COM":
      return "committee";

    default:
      return "unknown";
  }
}

function classifyTransaction(transaction, item) {
  const receiptCategory = classifyReceipt(item);

  const contributorCategory =
    classifyContributor(transaction.contributorType);

  const memo = (
    transaction.memoText || ""
  ).toUpperCase();

  const memoCode = (
    transaction.memoCode || ""
  ).toUpperCase();

  const isMemoEntry = memoCode === "X";

  const isInKind =
    /\bIN[\s-]*KIND\b/.test(memo);

  const isRefund =
    /\bREFUND(?:ED|S)?\b/.test(memo);

  const isReimbursement =
    /\bREIMBURSE(?:MENT|D|MENTS)?\b/.test(memo);

  const isNegative =
    transaction.contributionAmount !== null &&
    transaction.contributionAmount < 0;

  const isZero =
    transaction.contributionAmount === 0;

  const isAdjustment =
    isNegative ||
    /\b(ADJUSTMENT|CORRECTION|REVERSAL|REDESIGNATION|REATTRIBUTION)\b/
      .test(memo);

  const hasBackReference =
    Boolean(transaction.backReferenceTransactionId);

  const isEarmarked =
    /\bEARMARK(?:ED|ING)?\b/.test(memo) ||
    Boolean(transaction.conduitCommitteeId);

  const previouslyReported =
    /\bPREVIOUSLY REPORTED\b/.test(memo);

  const isAmendedFiling =
    transaction.amendmentIndicator === "A";

  const contributionCategories = [
    "party_contribution",
    "political_committee_contribution"
  ];

  const isContributionCategory =
    contributionCategories.includes(receiptCategory);

  const exclusionReasons = [];
  const reviewReasons = [];

  if (isMemoEntry) {
    exclusionReasons.push("memo_entry");
  }

  if (!isContributionCategory) {
    exclusionReasons.push(
      "not_target_contribution_category"
    );
  }

  if (isRefund) {
    exclusionReasons.push("refund");
  }

  if (isReimbursement) {
    exclusionReasons.push("reimbursement");
  }

  if (isAdjustment) {
    exclusionReasons.push("potential_adjustment");
    reviewReasons.push("adjustment_reconciliation");
  }

  if (isZero) {
    exclusionReasons.push("zero_amount");
  }

  if (transaction.contributionAmount === null) {
    exclusionReasons.push("missing_amount");
    reviewReasons.push("missing_amount");
  }

  if (!transaction.contributorCommitteeId) {
    exclusionReasons.push(
      "missing_contributor_committee_id"
    );

    reviewReasons.push(
      "contributor_identity_unverified"
    );
  }

  if (!transaction.recordId) {
    exclusionReasons.push("missing_record_id");
    reviewReasons.push("missing_record_id");
  }

  if (!transaction.transactionId) {
    exclusionReasons.push("missing_transaction_id");
    reviewReasons.push("missing_transaction_id");
  }

  if (!transaction.fileNumber) {
    exclusionReasons.push("missing_file_number");
    reviewReasons.push("missing_file_number");
  }

  if (receiptCategory === "unclassified") {
    reviewReasons.push("unclassified_reporting_line");
  }

  if (hasBackReference) {
    exclusionReasons.push("linked_transaction");
    reviewReasons.push("back_reference_reconciliation");
  }

  if (isEarmarked) {
    exclusionReasons.push("earmarked_or_conduit_record");
    reviewReasons.push("conduit_reconciliation");
  }

  if (previouslyReported) {
    exclusionReasons.push("previously_reported");
    reviewReasons.push("previous_reporting_reconciliation");
  }

  if (contributorCategory === "unknown") {
    reviewReasons.push("unknown_contributor_type");
  }

  if (
    memoCode &&
    memoCode !== "X"
  ) {
    exclusionReasons.push("unrecognized_memo_code");
    reviewReasons.push("memo_code_review");
  }

  if (
    receiptCategory === "party_contribution" &&
    contributorCategory !== "political_party"
  ) {
    exclusionReasons.push("contributor_type_mismatch");
    reviewReasons.push("reporting_classification_review");
  }

  if (
    receiptCategory === "political_committee_contribution" &&
    contributorCategory === "political_party"
  ) {
    exclusionReasons.push("contributor_type_mismatch");
    reviewReasons.push("reporting_classification_review");
  }

  if (isAmendedFiling) {
    reviewReasons.push("amended_filing_reconciliation");
  }

  return {
    receiptCategory,
    contributorCategory,

    isContributionCategory,
    isMemoEntry,
    isInKind,
    isRefund,
    isReimbursement,
    isNegative,
    isZero,
    isAdjustment,
    isEarmarked,
    hasBackReference,
    previouslyReported,
    isAmendedFiling,

    aggregationEligible:
      exclusionReasons.length === 0,

    exclusionReasons,

    requiresReview:
      reviewReasons.length > 0,

    reviewReasons,

    reconciliationStatus: "not_reconciled",

    finalAggregationEligible: false
  };
}

function summarizePage(transactions) {
  const summary = {
    totalRecords: transactions.length,
    preliminaryEligibleRecords: 0,
    excludedRecords: 0,
    reviewRequiredRecords: 0,
    memoEntries: 0,
    inKindEntries: 0,
    refundEntries: 0,
    reimbursementEntries: 0,
    adjustmentEntries: 0,
    negativeEntries: 0,
    amendedFilingEntries: 0,
    earmarkedEntries: 0,
    backReferenceEntries: 0,
    missingAmountEntries: 0,
    missingContributorIdEntries: 0,
    duplicateRecordIdEntries: 0,
    receiptCategories: {},
    contributorCategories: {},
    exclusionReasonCounts: {},
    reviewReasonCounts: {}
  };

  const seenRecordIds = new Set();

  function increment(object, key) {
    object[key] = (object[key] || 0) + 1;
  }

  for (const transaction of transactions) {
    const classification = transaction.classification;

    if (transaction.recordId) {
      if (seenRecordIds.has(transaction.recordId)) {
        summary.duplicateRecordIdEntries++;

        classification.aggregationEligible = false;

        classification.requiresReview = true;

        classification.exclusionReasons.push(
          "duplicate_record_id_on_page"
        );

        classification.reviewReasons.push(
          "duplicate_record_id_on_page"
        );
      }

      seenRecordIds.add(transaction.recordId);
    }

    if (classification.aggregationEligible) {
      summary.preliminaryEligibleRecords++;
    } else {
      summary.excludedRecords++;
    }

    if (classification.requiresReview) {
      summary.reviewRequiredRecords++;
    }

    if (classification.isMemoEntry) {
      summary.memoEntries++;
    }

    if (classification.isInKind) {
      summary.inKindEntries++;
    }

    if (classification.isRefund) {
      summary.refundEntries++;
    }

    if (classification.isReimbursement) {
      summary.reimbursementEntries++;
    }

    if (classification.isAdjustment) {
      summary.adjustmentEntries++;
    }

    if (classification.isNegative) {
      summary.negativeEntries++;
    }

    if (classification.isAmendedFiling) {
      summary.amendedFilingEntries++;
    }

    if (classification.isEarmarked) {
      summary.earmarkedEntries++;
    }

    if (classification.hasBackReference) {
      summary.backReferenceEntries++;
    }

    if (transaction.contributionAmount === null) {
      summary.missingAmountEntries++;
    }

    if (!transaction.contributorCommitteeId) {
      summary.missingContributorIdEntries++;
    }

    increment(
      summary.receiptCategories,
      classification.receiptCategory
    );

    increment(
      summary.contributorCategories,
      classification.contributorCategory
    );

    for (const reason of classification.exclusionReasons) {
      increment(summary.exclusionReasonCounts, reason);
    }

    for (const reason of classification.reviewReasons) {
      increment(summary.reviewReasonCounts, reason);
    }
  }

  return summary;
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

  const pageSize = Number(
    query.pageSize || 25
  );

  const category = String(
    query.category || "all"
  ).trim().toLowerCase();

  const lastIndex = cleanText(query.lastIndex);

  const lastReceiptDate = cleanText(
    query.lastReceiptDate
  );

  const sortNullOnly =
    query.sortNullOnly === "true";

  const apiKey = process.env.FEC_API_KEY;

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
      error: "Invalid FEC reporting cycle.",
      note: "Use an even-numbered reporting year."
    });
  }

  if (
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 100
  ) {
    return respond(400, {
      success: false,
      error: "Invalid page size.",
      note: "Use a page size between 1 and 100."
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
      error: "Invalid receipt category.",
      allowedCategories: Object.keys(CATEGORIES)
    });
  }

  if (lastIndex && !/^\d+$/.test(lastIndex)) {
    return respond(400, {
      success: false,
      error: "Invalid pagination index."
    });
  }

  if (
    lastReceiptDate &&
    !/^\d{4}-\d{2}-\d{2}$/.test(lastReceiptDate)
  ) {
    return respond(400, {
      success: false,
      error: "Invalid pagination receipt date."
    });
  }

  if (
    (lastReceiptDate || sortNullOnly) &&
    !lastIndex
  ) {
    return respond(400, {
      success: false,
      error: "Pagination index is required."
    });
  }

  if (
    lastIndex &&
    !lastReceiptDate &&
    !sortNullOnly
  ) {
    return respond(400, {
      success: false,
      error: "Pagination receipt date is required."
    });
  }

  if (lastReceiptDate && sortNullOnly) {
    return respond(400, {
      success: false,
      error: "Conflicting pagination parameters."
    });
  }

  if (!apiKey) {
    return respond(500, {
      success: false,
      error: "FEC API key is not configured."
    });
  }

  const selectedCategory = CATEGORIES[category];

  const sourceParams = new URLSearchParams({
    committee_id: committeeId,
    two_year_transaction_period: String(cycle)
  });

  if (selectedCategory.lineNumber) {
    sourceParams.set(
      "line_number",
      selectedCategory.lineNumber
    );
  }

  const sourceUrl =
    `https://www.fec.gov/data/receipts/?${sourceParams}`;

  try {
    const params = new URLSearchParams({
      api_key: apiKey,
      committee_id: committeeId,
      two_year_transaction_period: String(cycle),
      per_page: String(pageSize),
      sort: "-contribution_receipt_date",
      sort_nulls_last: "true"
    });

    if (selectedCategory.contributorType) {
      params.set(
        "contributor_type",
        selectedCategory.contributorType
      );
    }

    if (selectedCategory.lineNumber) {
      params.set(
        "line_number",
        selectedCategory.lineNumber
      );
    }

    if (lastIndex) {
      params.set("last_index", lastIndex);
    }

    if (lastReceiptDate) {
      params.set(
        "last_contribution_receipt_date",
        lastReceiptDate
      );
    }

    if (sortNullOnly) {
      params.set("sort_null_only", "true");
    }

    const response = await fetch(
      `${FEC_BASE}/schedules/schedule_a/?${params}`,
      {
        headers: {
          Accept: "application/json"
        },
        signal: AbortSignal.timeout(15000)
      }
    );

    if (!response.ok) {
      return respond(
        response.status === 429 ? 429 : 502,
        {
          success: false,
          error: "Unable to retrieve political contributions.",
          upstreamStatus: response.status,
          retryable:
            response.status === 429 ||
            response.status >= 500,
          source: "Federal Election Commission",
          sourceUrl,
          durationMs: Date.now() - startedAt
        }
      );
    }

    const data = await response.json();

    if (!Array.isArray(data.results)) {
      throw new Error("Invalid FEC response.");
    }

    const transactions = data.results.map((item) => {
      const reportedContributorId = cleanText(
        item.contributor_id
      );

      const contributorCommitteeId =
        reportedContributorId &&
        /^C\d{8}$/.test(reportedContributorId)
          ? reportedContributorId
          : null;

      const imageNumber = cleanText(
        item.image_number
      );

      const memoCode = cleanText(item.memo_code);

      const transaction = {
        transactionId: cleanText(
          item.transaction_id
        ),

        recordId: cleanText(item.sub_id),

        recipientCommitteeId: cleanText(
          item.committee_id
        ),

        contributorName: cleanText(
          item.contributor_name
        ),

        contributorCommitteeId,

        contributorType: cleanText(
          item.entity_type
        ),

        contributorTypeLabel: cleanText(
          item.entity_type_desc
        ),

        contributionAmount: cleanNumber(
          item.contribution_receipt_amount
        ),

        contributionDate: cleanText(
          item.contribution_receipt_date
        ),

        reportingCycle: cleanNumber(
          item.two_year_transaction_period
        ),

        electionType: cleanText(
          item.fec_election_type_desc
        ),

        lineNumber: cleanText(
          item.line_number
        ),

        filingForm: cleanText(
          item.filing_form
        ),

        fileNumber: cleanText(
          item.file_number
        ),

        backReferenceTransactionId: cleanText(
          item.back_reference_transaction_id
        ),

        conduitCommitteeId: cleanText(
          item.conduit_committee_id
        ),

        conduitCommitteeName: cleanText(
          item.conduit_committee_name
        ),

        memoCode,

        memoText: cleanText(item.memo_text),

        isMemoEntry:
          memoCode === null
            ? null
            : memoCode.toUpperCase() === "X",

        amendmentIndicator: cleanText(
          item.amendment_indicator
        ),

        imageNumber,

        contributorFecUrl:
          contributorCommitteeId
            ? `https://www.fec.gov/data/committee/${contributorCommitteeId}/`
            : null,

        filingUrl:
          imageNumber && /^\d+$/.test(imageNumber)
            ? `https://docquery.fec.gov/cgi-bin/fecimg/?${imageNumber}`
            : null
      };

      transaction.classification =
        classifyTransaction(transaction, item);

      return transaction;
    });

    const classificationSummary =
      summarizePage(transactions);

    const pagination = data.pagination || {};

    const lastIndexes =
      pagination.last_indexes || {};

    const nextIndex = cleanText(
      lastIndexes.last_index
    );

    const nextReceiptDate = cleanText(
      lastIndexes.last_contribution_receipt_date
    );

    const nextSortNullOnly =
      lastIndexes.sort_null_only === true ||
      lastIndexes.sort_null_only === "true" ||
      lastIndexes.sort_null_only === "True";

    const repeatedCursor =
      Boolean(lastIndex) &&
      nextIndex === lastIndex &&
      nextReceiptDate === lastReceiptDate &&
      nextSortNullOnly === sortNullOnly;

    const hasMore =
      transactions.length > 0 &&
      Boolean(nextIndex) &&
      Boolean(nextReceiptDate || nextSortNullOnly) &&
      !repeatedCursor;

    const totalReportedRecords = cleanNumber(
      pagination.count
    );

    return respond(200, {
      success: true,

      committeeId,

      cycle,

      currency: "USD",

      category,

      categoryLabel: selectedCategory.label,

      appliedFilters: {
        contributorType:
          selectedCategory.contributorType,

        filingForm:
          selectedCategory.lineNumber ? "F3" : null,

        lineNumber:
          selectedCategory.lineNumber
      },

      sourceType:
        category === "all"
          ? "Itemized political committee receipts"
          : "Itemized Form 3 receipts",

      classificationVersion: "1.0.0",

      transactions,

      count: transactions.length,

      classificationSummary,

      pagination: {
        mode: "cursor",

        pageSize,

        totalReportedRecords,

        isCountExact:
          pagination.is_count_exact ?? null,

        hasMore,

        repeatedCursor,

        nextCursor: hasMore
          ? {
              lastIndex: nextIndex,
              lastReceiptDate:
                nextSortNullOnly
                  ? null
                  : nextReceiptDate,
              sortNullOnly: nextSortNullOnly
            }
          : null
      },

      dataQuality: {
        classified: true,
        aggregated: false,
        ranked: false,
        preliminaryEligibilityOnly: true,
        finalAggregationReady: false,
        amendmentReconciliationComplete: false,
        crossPageDeduplicationComplete: false,
        contributorIdentityVerified: false,
        memoEntriesPreserved: true,
        negativeAmountsPreserved: true,
        missingValuesPreserved: true,
        independentExpendituresIncluded: false
      },

      complete: false,

      source: "Federal Election Commission",

      sourceUrl,

      retrievedAt: new Date().toISOString(),

      durationMs: Date.now() - startedAt,

      note:
        "Transactions are classified using reported Form 3 lines, contributor entity types, memo codes and textual indicators. Textual classifications are heuristic. Preliminary aggregation eligibility does not establish that a transaction is unique, fully reconciled, legally classified or attributable to a verified contributor. No definitive contribution totals or rankings are calculated. Memo entries, adjustments and transfers remain available for transparency. Independent expenditures are not included. Pagination cursors must be reused with the same committee, reporting cycle and category."
    });

  } catch (error) {
    return respond(502, {
      success: false,
      error: "Unable to retrieve political contributions.",
      retryable: true,
      source: "Federal Election Commission",
      sourceUrl,
      durationMs: Date.now() - startedAt
    });
  }
};
