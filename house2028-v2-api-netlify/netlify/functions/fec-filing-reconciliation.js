
const BASE_URL = "https://api.open.fec.gov/v1";
const MAX_PAGES = 10;
const PAGE_SIZE = 100;

const FIELDS = {
  totalReceipts: [
    "total_receipts_period",
    "receipts"
  ],
  totalContributions: [
    "total_contributions_period",
    "contributions"
  ],
  individualContributions: [
    "total_individual_contributions_period",
    "individual_contributions"
  ],
  politicalCommitteeContributions: [
    "other_political_committee_contributions_period",
    "other_political_committee_contributions"
  ],
  politicalPartyContributions: [
    "political_party_committee_contributions_period",
    "political_party_committee_contributions"
  ],
  transfersFromAuthorizedCommittees: [
    "transfers_from_other_authorized_committee_period",
    "transfers_from_other_authorized_committee"
  ],
  contributionRefunds: [
    "total_contribution_refunds_period",
    "contribution_refunds"
  ],
  totalDisbursements: [
    "total_disbursements_period",
    "disbursements"
  ]
};

function respond(statusCode, body) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    },
    body: JSON.stringify(body)
  };
}

function toCents(value) {
  if (
    value === null ||
    value === undefined ||
    value === "" ||
    typeof value === "boolean"
  ) return null;

  const number = Number(value);

  return Number.isFinite(number)
    ? Math.round(number * 100)
    : null;
}

function toDollars(cents) {
  return cents === null ? null : cents / 100;
}

function dateOnly(value) {
  return typeof value === "string"
    ? value.slice(0, 10)
    : null;
}

function dayNumber(value) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return null;
  }

  const timestamp = Date.parse(value + "T00:00:00Z");

  return Number.isFinite(timestamp)
    ? timestamp / 86400000
    : null;
}

async function fecRequest(path, params, signal) {
  const url = new URL(BASE_URL + path);

  url.searchParams.set("api_key", process.env.FEC_API_KEY);

  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, String(value));
  }

  const response = await fetch(url, { signal });

  if (response.status === 404) {
    return {
      results: [],
      pagination: { count: 0, pages: 0 },
      notFound: true
    };
  }

  if (!response.ok) {
    throw new Error(`FEC returned HTTP ${response.status}`);
  }

  return response.json();
}

async function fetchAll(path, params, signal) {
  const records = [];
  let expectedCount = null;
  let pagesFetched = 0;
  let paginationExhausted = false;
  let countChanged = false;
  let countExact = true;
  let notFound = false;

  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await fecRequest(path, {
      ...params,
      page,
      per_page: PAGE_SIZE
    }, signal);

    pagesFetched++;
    notFound = notFound || data.notFound === true;

    const pagination = data.pagination || {};
    const count = pagination.count ?? null;

    if (page === 1) {
      expectedCount = count;
    } else if (count !== expectedCount) {
      countChanged = true;
    }

    if (pagination.is_count_exact === false) {
      countExact = false;
    }

    records.push(...(data.results || []));

    if (
      Number.isInteger(pagination.pages) &&
      page >= pagination.pages
    ) {
      paginationExhausted = true;
      break;
    }
  }

  return {
    records,
    pagesFetched,
    expectedCount,
    paginationExhausted,
    countChanged,
    countExact,
    notFound,
    complete:
      !notFound &&
      paginationExhausted &&
      !countChanged &&
      countExact &&
      expectedCount !== null &&
      records.length === expectedCount
  };
}

function normalizeReport(report) {
  const amounts = {};

  for (const [key, fields] of Object.entries(FIELDS)) {
    amounts[key] = toCents(report[fields[0]]);
  }

  return {
    fileNumber: String(report.file_number ?? ""),
    mostRecentFileNumber:
      String(report.most_recent_file_number ?? ""),
    previousFileNumber:
      String(report.previous_file_number ?? ""),
    amendmentChain: Array.isArray(report.amendment_chain)
      ? report.amendment_chain.map(String)
      : [],
    amendmentIndicator: report.amendment_indicator ?? null,
    mostRecent: report.most_recent ?? null,
    isAmended: report.is_amended ?? null,
    reportType: report.report_type ?? null,
    reportForm: report.report_form ?? null,
    coverageStartDate: dateOnly(report.coverage_start_date),
    coverageEndDate: dateOnly(report.coverage_end_date),
    receiptDate: dateOnly(report.receipt_date),
    sourceUrl: report.html_url ?? report.pdf_url ?? null,
    amounts
  };
}

function sumAmounts(reports) {
  const totals = {};

  for (const key of Object.keys(FIELDS)) {
    const values = reports.map(report => report.amounts[key]);

    totals[key] =
      values.length > 0 &&
      values.every(value => value !== null)
        ? values.reduce((sum, value) => sum + value, 0)
        : null;
  }

  return totals;
}

function displayAmounts(amounts) {
  return Object.fromEntries(
    Object.entries(amounts).map(([key, value]) => [
      key,
      toDollars(value)
    ])
  );
}

function inspectCoverage(reports, cycle) {
  const overlaps = [];
  const gaps = [];
  const invalidPeriods = [];

  const cycleStart = dayNumber(`${cycle - 1}-01-01`);
  const cycleEnd = dayNumber(`${cycle}-12-31`);

  let previousEnd = null;
  let previousFile = null;
  let firstStart = null;

  for (const report of reports) {
    const start = dayNumber(report.coverageStartDate);
    const end = dayNumber(report.coverageEndDate);

    if (
      start === null ||
      end === null ||
      end < start ||
      start < cycleStart ||
      end > cycleEnd
    ) {
      invalidPeriods.push(report.fileNumber);
      continue;
    }

    if (firstStart === null) firstStart = start;

    if (previousEnd !== null) {
      if (start <= previousEnd) {
        overlaps.push({
          previousFileNumber: previousFile,
          fileNumber: report.fileNumber,
          overlapDays: Math.min(previousEnd, end) - start + 1
        });
      } else if (start > previousEnd + 1) {
        gaps.push({
          previousFileNumber: previousFile,
          fileNumber: report.fileNumber,
          gapDays: start - previousEnd - 1
        });
      }
    }

    if (previousEnd === null || end > previousEnd) {
      previousEnd = end;
      previousFile = report.fileNumber;
    }
  }

  return {
    overlaps,
    gaps,
    invalidPeriods,
    leadingGapDays:
      firstStart === null ? null : firstStart - cycleStart,
    remainingCycleDays:
      previousEnd === null ? null : cycleEnd - previousEnd,
    internallyContinuous:
      reports.length > 0 &&
      overlaps.length === 0 &&
      gaps.length === 0 &&
      invalidPeriods.length === 0
  };
}

exports.handler = async function (event) {
  const startedAt = Date.now();

  if (event.httpMethod !== "GET") {
    return respond(405, {
      success: false,
      error: "Method not allowed."
    });
  }

  const params = event.queryStringParameters || {};
  const committeeId = String(params.committeeId || "")
    .trim()
    .toUpperCase();

  const cycle = Number(params.cycle);

  if (!/^C\d{8}$/.test(committeeId)) {
    return respond(400, {
      success: false,
      error: "Invalid FEC committee identifier."
    });
  }

  const currentYear = new Date().getUTCFullYear();
  const currentCycle = currentYear + currentYear % 2;

  if (
    !/^\d{4}$/.test(String(params.cycle || "")) ||
    !Number.isInteger(cycle) ||
    cycle < 1980 ||
    cycle > currentCycle ||
    cycle % 2 !== 0
  ) {
    return respond(400, {
      success: false,
      error: "Invalid reporting cycle."
    });
  }

  if (!process.env.FEC_API_KEY) {
    return respond(500, {
      success: false,
      error: "FEC API key is not configured."
    });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);

  try {
    const [reportData, totalsData] = await Promise.all([
      fetchAll(
        `/committee/${committeeId}/reports/`,
        {
          cycle,
          sort: "beginning_image_number"
        },
        controller.signal
      ),
      fetchAll(
        `/committee/${committeeId}/totals/`,
        { cycle },
        controller.signal
      )
    ]);

    const warnings = [];
    const reportsByFile = new Map();
    const duplicateFiles = [];
    const unresolvedFiles = [];
    const unsupportedFiles = [];
    const mismatchedFiles = [];

    for (const raw of reportData.records) {
      const report = normalizeReport(raw);

      if (
        raw.committee_id !== committeeId ||
        Number(raw.cycle) !== cycle
      ) {
        mismatchedFiles.push(report.fileNumber);
        continue;
      }

      if (report.reportForm !== "Form 3") {
        unsupportedFiles.push(report.fileNumber);
        continue;
      }

      if (!report.fileNumber) {
        unresolvedFiles.push("Missing file number");
        continue;
      }

      if (reportsByFile.has(report.fileNumber)) {
        duplicateFiles.push(report.fileNumber);
        continue;
      }

      reportsByFile.set(report.fileNumber, report);
    }

    const latestReports = [];
    const supersededReports = [];

    for (const report of reportsByFile.values()) {
      if (
        report.mostRecent === true &&
        report.isAmended === false &&
        report.mostRecentFileNumber === report.fileNumber
      ) {
        latestReports.push(report);
        continue;
      }

      const replacement = reportsByFile.get(
        report.mostRecentFileNumber
      );

      if (
        report.mostRecent === false &&
        report.isAmended === true &&
        replacement &&
        replacement.fileNumber !== report.fileNumber &&
        replacement.mostRecent === true &&
        replacement.isAmended === false &&
        replacement.mostRecentFileNumber === replacement.fileNumber &&
        replacement.amendmentChain.includes(report.fileNumber)
      ) {
        supersededReports.push(report);
      } else {
        unresolvedFiles.push(report.fileNumber);
      }
    }

    latestReports.sort((a, b) =>
      (a.coverageStartDate || "").localeCompare(
        b.coverageStartDate || ""
      )
    );

    const coverage = inspectCoverage(latestReports, cycle);

    const matchingTotals = totalsData.records.filter(
      total =>
        total.committee_id === committeeId &&
        Number(total.cycle) === cycle
    );

    const officialTotal =
      totalsData.complete && matchingTotals.length === 1
        ? matchingTotals[0]
        : null;

    const reportTotals = sumAmounts(latestReports);
    const officialTotals = {};
    const comparison = {};

    for (const [key, fields] of Object.entries(FIELDS)) {
      const control = officialTotal
        ? toCents(officialTotal[fields[1]])
        : null;

      const calculated = reportTotals[key];

      const variance =
        control !== null && calculated !== null
          ? calculated - control
          : null;

      officialTotals[key] = control;

      comparison[key] = {
        reportDerivedAmount: toDollars(calculated),
        officialCycleAmount: toDollars(control),
        variance: toDollars(variance),
        exactMatch: variance === null ? null : variance === 0
      };
    }

    const amendmentAdjustments = [];

    for (const latest of latestReports) {
      const originalFile = latest.amendmentChain[0];

      const original = supersededReports.find(
        report => report.fileNumber === originalFile
      );

      if (!original) continue;

      const adjustments = {};

      for (const key of Object.keys(FIELDS)) {
        const before = original.amounts[key];
        const after = latest.amounts[key];

        adjustments[key] =
          before !== null && after !== null
            ? toDollars(after - before)
            : null;
      }

      amendmentAdjustments.push({
        originalFileNumber: original.fileNumber,
        latestFileNumber: latest.fileNumber,
        reportType: latest.reportType,
        originalCoverageStartDate: original.coverageStartDate,
        originalCoverageEndDate: original.coverageEndDate,
        coverageStartDate: latest.coverageStartDate,
        coverageEndDate: latest.coverageEndDate,
        adjustments
      });
    }

    const firstReport = latestReports[0] || null;

    const lastReport =
      latestReports[latestReports.length - 1] || null;

    const reportCoverageStart =
      firstReport?.coverageStartDate ?? null;

    const reportCoverageEnd =
      lastReport?.coverageEndDate ?? null;

    const officialCoverageStart =
      dateOnly(officialTotal?.coverage_start_date);

    const officialCoverageEnd =
      dateOnly(officialTotal?.coverage_end_date);

    const transactionCoverageDate =
      dateOnly(officialTotal?.transaction_coverage_date);

    const coverageDatesMatch =
      reportCoverageStart !== null &&
      reportCoverageEnd !== null &&
      reportCoverageStart === officialCoverageStart &&
      reportCoverageEnd === officialCoverageEnd;

    const reportSelectionComplete =
      reportData.complete &&
      latestReports.length > 0 &&
      duplicateFiles.length === 0 &&
      unresolvedFiles.length === 0 &&
      unsupportedFiles.length === 0 &&
      mismatchedFiles.length === 0;

    const allControlsMatch = Object.values(comparison)
      .every(metric => metric.exactMatch === true);

    const reportControlsReconciled =
      reportSelectionComplete &&
      coverage.internallyContinuous &&
      coverageDatesMatch &&
      allControlsMatch;

    if (!reportData.complete) {
      warnings.push("Report retrieval was incomplete or unavailable.");
    }

    if (duplicateFiles.length) {
      warnings.push("Duplicate report file numbers were encountered.");
    }

    if (unresolvedFiles.length) {
      warnings.push("Some report amendment chains remain unresolved.");
    }

    if (unsupportedFiles.length || mismatchedFiles.length) {
      warnings.push("Unsupported or mismatched reports were excluded.");
    }

    if (!coverage.internallyContinuous) {
      warnings.push("Report coverage is missing, overlapping or discontinuous.");
    }

    if (!coverageDatesMatch) {
      warnings.push("Report and official cycle coverage dates do not match.");
    }

    if (!officialTotal) {
      warnings.push("A unique official cycle total was not established.");
    }

    if (!allControlsMatch) {
      warnings.push("One or more financial controls remain unreconciled.");
    }

    if (
      transactionCoverageDate &&
      officialCoverageEnd &&
      transactionCoverageDate !== officialCoverageEnd
    ) {
      warnings.push(
        "FEC transaction and financial summary coverage dates differ."
      );
    }

    warnings.push(
      "Schedule A transaction-level amendment reconciliation has not been performed."
    );

    return respond(200, {
      success: true,
      committeeId,
      cycle,
      currency: "USD",
      reconciliationVersion: "1.0.0",

      status: latestReports.length === 0
        ? "no_data"
        : reportControlsReconciled
          ? "report_controls_reconciled"
          : "review_required",

      retrieval: {
        reportsRetrieved: reportData.records.length,
        expectedReports: reportData.expectedCount,
        reportPagesFetched: reportData.pagesFetched,
        reportRetrievalComplete: reportData.complete,
        totalsRetrievalComplete: totalsData.complete
      },

      reportSelection: {
        latestReportCount: latestReports.length,
        supersededReportCount: supersededReports.length,
        duplicateFiles,
        unresolvedFiles,
        unsupportedFiles,
        mismatchedFiles
      },

      coverage: {
        reportCoverageStart,
        reportCoverageEnd,
        officialCoverageStart,
        officialCoverageEnd,
        transactionCoverageDate,
        coverageDatesMatch,
        ...coverage
      },

      reportDerivedTotals: displayAmounts(reportTotals),
      officialCycleTotals: displayAmounts(officialTotals),
      comparison,

      amendmentAdjustments,

      latestReports: latestReports.map(report => ({
        ...report,
        amounts: displayAmounts(report.amounts)
      })),

      dataQuality: {
        reportSelectionComplete,
        reportControlsReconciled,
        allControlsMatch,
        transactionAmendmentReconciliationComplete: false,
        contributorRankingsReady: false
      },

      complete: false,
      warnings,

      source: "Federal Election Commission",
      sourceUrl:
        `https://www.fec.gov/data/committee/${committeeId}/?cycle=${cycle}`,

      retrievedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt
    });

  } catch (error) {
    return respond(502, {
      success: false,
      error: error.name === "AbortError"
        ? "FEC request timed out."
        : "Unable to retrieve FEC financial reports."
    });
  } finally {
    clearTimeout(timeout);
  }
};
