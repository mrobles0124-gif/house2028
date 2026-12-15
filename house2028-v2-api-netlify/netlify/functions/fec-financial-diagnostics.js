
const BASE_URL = "https://api.open.fec.gov/v1";

const headers = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};

function respond(statusCode, data) {
  return {
    statusCode,
    headers,
    body: JSON.stringify(data)
  };
}

async function fecRequest(path, params, apiKey) {
  const url = new URL(`${BASE_URL}${path}`);

  url.searchParams.set("api_key", apiKey);

  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined) {
      url.searchParams.set(key, String(value));
    }
  }

  const response = await fetch(url, {
    signal: AbortSignal.timeout(10000)
  });

  if (!response.ok) {
    throw new Error(`FEC returned HTTP ${response.status}`);
  }

  return response.json();
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const number = Number(value);

  return Number.isFinite(number) ? number : null;
}

exports.handler = async function (event) {
  const startedAt = Date.now();

  try {
    if (event.httpMethod !== "GET") {
      return respond(405, {
        success: false,
        error: "Method not allowed."
      });
    }

    const params = event.queryStringParameters || {};

    const committeeId = String(
      params.committeeId || ""
    ).trim().toUpperCase();

    const cycle = Number(params.cycle || 2026);

    if (!/^C\d{8}$/.test(committeeId)) {
      return respond(400, {
        success: false,
        error: "Invalid FEC committee identifier."
      });
    }

    if (
      !Number.isInteger(cycle) ||
      cycle < 1980 ||
      cycle > 2100 ||
      cycle % 2 !== 0
    ) {
      return respond(400, {
        success: false,
        error: "Invalid reporting cycle."
      });
    }

    const apiKey = process.env.FEC_API_KEY;

    if (!apiKey) {
      return respond(500, {
        success: false,
        error: "FEC API key is not configured."
      });
    }

    const requests = await Promise.allSettled([
      fecRequest(
        `/committee/${committeeId}/totals/`,
        {
          cycle,
          per_page: 100
        },
        apiKey
      ),

      fecRequest(
        `/committee/${committeeId}/reports/`,
        {
          cycle,
          per_page: 100
        },
        apiKey
      ),

      fecRequest(
        `/committee/${committeeId}/filings/`,
        {
          cycle,
          per_page: 100
        },
        apiKey
      )
    ]);

    function extract(result) {
      if (result.status === "fulfilled") {
        return {
          success: true,
          results: result.value.results || [],
          pagination: result.value.pagination || null
        };
      }

      return {
        success: false,
        results: [],
        pagination: null,
        error: result.reason?.message || "Request failed."
      };
    }

    const totalsData = extract(requests[0]);
    const reportsData = extract(requests[1]);
    const filingsData = extract(requests[2]);

    const matchingTotals = totalsData.results.filter(
      row =>
        row.committee_id === committeeId &&
        Number(row.cycle) === cycle
    );

    const total =
      matchingTotals.length === 1
        ? matchingTotals[0]
        : null;

    const controlTotals = total
      ? {
          totalReceipts: numberOrNull(total.receipts),

          totalContributions: numberOrNull(
            total.contributions
          ),

          individualContributions: numberOrNull(
            total.individual_contributions
          ),

          politicalCommitteeContributions: numberOrNull(
            total.other_political_committee_contributions
          ),

          politicalPartyContributions: numberOrNull(
            total.political_party_committee_contributions
          ),

          transfersFromAuthorizedCommittees: numberOrNull(
  total.transfers_from_other_authorized_committee
),

transactionCoverageDate:
  total.transaction_coverage_date ?? null,

          contributionRefunds: numberOrNull(
            total.contribution_refunds
          ),

          totalDisbursements: numberOrNull(
            total.disbursements
          ),

          coverageStartDate:
            total.coverage_start_date ?? null,

          coverageEndDate:
            total.coverage_end_date ?? null
        }
      : null;

    const warnings = [];

    if (!total) {
      warnings.push(
        "A unique matching committee total was not established."
      );
    }

    if (!reportsData.success) {
      warnings.push("Financial reports could not be retrieved.");
    }

    if (!filingsData.success) {
      warnings.push("Filing metadata could not be retrieved.");
    }

    if ((reportsData.pagination?.pages || 0) > 1) {
      warnings.push("Additional financial report pages exist.");
    }

    if ((filingsData.pagination?.pages || 0) > 1) {
      warnings.push("Additional filing metadata pages exist.");
    }

    warnings.push(
      "Schedule A amendment reconciliation has not been performed."
    );

    return respond(200, {
      success: requests.some(
        request => request.status === "fulfilled"
      ),

      committeeId,
      cycle,
      currency: "USD",
      diagnosticsVersion: "1.0.0",

      controlTotals,

      retrieval: {
        totals: {
          success: totalsData.success,
          count: totalsData.results.length,
          matchingCount: matchingTotals.length,
          pagination: totalsData.pagination,
          error: totalsData.error || null
        },

        reports: {
          success: reportsData.success,
          count: reportsData.results.length,
          pagination: reportsData.pagination,
          error: reportsData.error || null
        },

        filings: {
          success: filingsData.success,
          count: filingsData.results.length,
          pagination: filingsData.pagination,
          error: filingsData.error || null
        }
      },

      availableFields: {
        totals: Object.keys(
          totalsData.results[0] || {}
        ).sort(),

        reports: Object.keys(
          reportsData.results[0] || {}
        ).sort(),

        filings: Object.keys(
          filingsData.results[0] || {}
        ).sort()
      },

      rawTotals: totalsData.results,

      sampleReports: reportsData.results.slice(0, 5),

      sampleFilings: filingsData.results.slice(0, 5),

      dataQuality: {
        diagnosticOnly: true,
        controlTotalsRetrieved: total !== null,
        controlTotalsReconciled: false,
        amendmentReconciliationComplete: false,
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
    return respond(500, {
      success: false,
      error: error.message,
      durationMs: Date.now() - startedAt
    });
  }
};
