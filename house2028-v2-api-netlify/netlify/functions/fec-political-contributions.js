
const FEC_BASE = "https://api.open.fec.gov/v1";

const RECEIPT_CATEGORIES = Object.freeze({
  all: {
    lineNumber: null,
    label: "Political committee receipts"
  },
  political: {
    lineNumber: "F3-11C",
    label: "Other political committee contributions"
  },
  party: {
    lineNumber: "F3-11B",
    label: "Political party contributions"
  },
  transfers: {
    lineNumber: "F3-12",
    label: "Transfers from other authorized committees"
  },
  other: {
    lineNumber: "F3-15",
    label: "Other receipts"
  }
});

const HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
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

exports.handler = async function (event) {
  const startedAt = Date.now();

  if (event.httpMethod !== "GET") {
    return respond(405, {
      success: false,
      error: "Method not allowed."
    });
  }

  const query = event.queryStringParameters || {};

  const category = String(
    query.category ?? "all"
  ).trim().toLowerCase();

  if (
    !Object.prototype.hasOwnProperty.call(
      RECEIPT_CATEGORIES,
      category
    )
  ) {
    return respond(400, {
      success: false,
      error: "Invalid receipt category.",
      allowedCategories: Object.keys(
        RECEIPT_CATEGORIES
      )
    });
  }

  const selectedCategory =
    RECEIPT_CATEGORIES[category];

  const committeeId = String(
    query.committeeId || ""
  ).trim().toUpperCase();

  const cycle = Number(
    query.cycle || currentCycle()
  );

  const pageSize = Number(
    query.pageSize || 25
  );

  const lastIndex = cleanText(query.lastIndex);

  const lastReceiptDate = cleanText(
    query.lastReceiptDate
  );

  const sortNullOnly =
    query.sortNullOnly === "true";

  const apiKey = process.env.FEC_API_KEY;

  // Validate committee identifier.

  if (!/^C\d{8}$/.test(committeeId)) {
    return respond(400, {
      success: false,
      error: "Invalid FEC committee identifier."
    });
  }

  // Validate reporting cycle.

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

  // Validate page size.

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

  // Validate pagination cursor.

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

  // Construct public source URL.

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

    // Preserve original behavior for category=all.
    // Other categories use Form 3 reporting lines.

    if (category === "all") {
      params.set(
        "contributor_type",
        "committee"
      );
    } else {
      params.set(
        "line_number",
        selectedCategory.lineNumber
      );
    }

    // Apply pagination cursor.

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
          category,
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

    // Normalize transactions while preserving raw
    // reporting classifications and missing values.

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

      return {
        transactionId: cleanText(
          item.transaction_id
        ),

        recordId: cleanText(
          item.sub_id
        ),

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

        memoText: cleanText(
          item.memo_text
        ),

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
    });

    // Extract pagination metadata.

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

    const hasMore =
      transactions.length > 0 &&
      Boolean(nextIndex) &&
      Boolean(nextReceiptDate || nextSortNullOnly);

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
          category === "all"
            ? "committee"
            : null,

        filingForm:
          selectedCategory.lineNumber
            ? "F3"
            : null,

        lineNumber:
          selectedCategory.lineNumber
      },

      sourceType:
        category === "all"
          ? "Itemized political committee receipts"
          : "Itemized Form 3 receipts",

      transactions,

      count: transactions.length,

      pagination: {
        mode: "cursor",

        pageSize,

        totalReportedRecords,

        isCountExact:
          pagination.is_count_exact ?? null,

        hasMore,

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
        aggregated: false,
        ranked: false,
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
        "These are itemized FEC receipts returned using the selected filter. Records may include memo entries, transfers, adjustments or other reporting classifications. Reporting-line classifications do not independently establish contributor identity. Transaction amounts should not be aggregated into definitive totals without classification, amendment and duplicate-record checks. Itemized receipts do not necessarily represent all reported receipts. Independent expenditures are not included. Pagination cursors must be reused with the same committee, reporting cycle and category."
    });

  } catch (error) {
    return respond(502, {
      success: false,
      error: "Unable to retrieve political contributions.",
      retryable: true,
      category,
      source: "Federal Election Commission",
      sourceUrl,
      durationMs: Date.now() - startedAt
    });
  }
};
