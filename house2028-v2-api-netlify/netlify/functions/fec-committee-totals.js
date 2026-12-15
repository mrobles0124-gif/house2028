
const FEC_BASE = 'https://api.open.fec.gov/v1';

function respond(statusCode, data) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    },
    body: JSON.stringify(data)
  };
}

// Preserve missing values instead of converting them to zero.
function amount(...values) {
  for (const value of values) {
    if (
      value === null ||
      value === undefined ||
      value === '' ||
      typeof value === 'boolean'
    ) {
      continue;
    }

    if (
      typeof value !== 'number' &&
      typeof value !== 'string'
    ) {
      continue;
    }

    if (typeof value === 'string' && !value.trim()) {
      continue;
    }

    const number = Number(value);

    if (Number.isFinite(number)) {
      return number;
    }
  }

  return null;
}

exports.handler = async function(event) {
  const startedAt = Date.now();

  if (event.httpMethod !== 'GET') {
    return respond(405, {
      success: false,
      error: 'Method not allowed.'
    });
  }

  const params = event.queryStringParameters || {};

  const committeeId = String(
    params.committeeId || ''
  ).trim().toUpperCase();

  const currentYear = new Date().getUTCFullYear();

  const currentCycle =
    currentYear % 2 === 0
      ? currentYear
      : currentYear + 1;

  const cycle = Number(
    params.cycle ?? currentCycle
  );

  // Validate committee identifier.
  if (!/^C\d{8}$/.test(committeeId)) {
    return respond(400, {
      success: false,
      error: 'Invalid FEC committee identifier.'
    });
  }

  // Validate two-year reporting cycle.
  if (
    !Number.isInteger(cycle) ||
    cycle < 1980 ||
    cycle > currentCycle ||
    cycle % 2 !== 0
  ) {
    return respond(400, {
      success: false,
      error: 'Invalid FEC reporting cycle.',
      note: 'Use an even-numbered reporting year.'
    });
  }

  const apiKey = process.env.FEC_API_KEY;

  if (!apiKey) {
    return respond(500, {
      success: false,
      error: 'FEC API key is not configured.'
    });
  }

  const sourceUrl =
    `https://www.fec.gov/data/committee/${committeeId}/` +
    `?cycle=${cycle}`;

  const url = new URL(
    `${FEC_BASE}/committee/${committeeId}/totals/`
  );

  url.searchParams.set('api_key', apiKey);
  url.searchParams.set('cycle', String(cycle));
  url.searchParams.set('per_page', '100');
  url.searchParams.set('page', '1');

  try {
    const response = await fetch(url.toString(), {
      headers: {
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(15000)
    });

    if (response.status === 404) {
      return respond(200, {
        success: true,
        found: false,
        committeeId,
        cycle,
        financials: null,
        reason: 'Committee totals resource not found.',
        source: 'Federal Election Commission',
        sourceUrl,
        retrievedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt
      });
    }

    if (!response.ok) {
      return respond(
        response.status === 429 ? 503 : 502,
        {
          success: false,
          error: 'Unable to retrieve FEC committee totals.',
          upstreamStatus: response.status,
          retryable:
            response.status === 429 ||
            response.status >= 500,
          durationMs: Date.now() - startedAt
        }
      );
    }

    const data = await response.json();

    if (!Array.isArray(data.results)) {
      return respond(502, {
        success: false,
        error: 'Invalid FEC financial response.'
      });
    }

    // Only accept records matching the requested
    // committee and reporting cycle.
    const matches = data.results.filter(record =>
      String(record.committee_id).toUpperCase() ===
        committeeId &&
      Number(record.cycle) === cycle
    );

    if (Number(data.pagination?.pages) > 1) {
      return respond(502, {
        success: false,
        error: 'Unexpected financial totals pagination.',
        note: 'Additional records require review.'
      });
    }

    if (matches.length === 0) {
      return respond(200, {
        success: true,
        found: false,
        committeeId,
        cycle,
        financials: null,
        reason: 'No financial totals found for this cycle.',
        source: 'Federal Election Commission',
        sourceUrl,
        retrievedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt
      });
    }

    // Do not silently combine multiple totals records.
    if (matches.length > 1) {
      return respond(502, {
        success: false,
        error: 'Multiple matching financial totals records.',
        committeeId,
        cycle,
        matchingRecords: matches.length
      });
    }

    const record = matches[0];

    const financials = {
      receipts: amount(record.receipts),

      disbursements: amount(
        record.disbursements
      ),

      cashOnHandBeginning: amount(
        record.cash_on_hand_beginning_period,
        record.cash_on_hand_begin_period
      ),

      cashOnHandEnding: amount(
        record.last_cash_on_hand_end_period,
        record.cash_on_hand_end_period
      ),

      debtsOwedByCommittee: amount(
        record.last_debts_owed_by_committee,
        record.debts_owed_by_committee
      ),

      debtsOwedToCommittee: amount(
        record.last_debts_owed_to_committee,
        record.debts_owed_to_committee
      ),

      totalContributions: amount(
        record.contributions
      ),

      individualContributions: amount(
        record.individual_contributions
      ),

      itemizedIndividualContributions: amount(
        record.individual_itemized_contributions
      ),

      unitemizedIndividualContributions: amount(
        record.individual_unitemized_contributions
      ),

      politicalPartyContributions: amount(
        record.political_party_committee_contributions
      ),

      otherPoliticalCommitteeContributions: amount(
        record.other_political_committee_contributions
      ),

      candidateContributions: amount(
        record.candidate_contribution,
        record.candidate_contributions
      ),

      transfersFromAuthorizedCommittees: amount(
        record.transfers_from_other_authorized_committee
      ),

      candidateLoans: amount(
        record.loans_made_by_candidate
      ),

      otherLoans: amount(
        record.all_other_loans
      ),

      totalLoansReceived: amount(
        record.loans,
        record.loans_received
      ),

      otherReceipts: amount(
        record.other_receipts
      ),

      operatingExpenditures: amount(
        record.operating_expenditures
      ),

      contributionRefunds: amount(
        record.contribution_refunds
      ),

      refundedIndividualContributions: amount(
        record.refunded_individual_contributions
      ),

      refundedPoliticalPartyContributions: amount(
        record.refunded_political_party_committee_contributions
      ),

      refundedOtherPoliticalCommitteeContributions: amount(
        record.refunded_other_political_committee_contributions
      ),

      netContributions: amount(
        record.net_contributions
      ),

      netOperatingExpenditures: amount(
        record.net_operating_expenditures
      )
    };

    const unavailableFields = Object.entries(financials)
      .filter(([, value]) => value === null)
      .map(([key]) => key);

    return respond(200, {
      success: true,
      found: true,
      committeeId,
      committeeName: record.committee_name || null,
      committeeType: record.committee_type || null,
      committeeDesignation:
        record.committee_designation || null,

      cycle,
      currency: 'USD',

      reportingPeriod: {
        cycleStartYear: cycle - 1,
        cycleEndYear: cycle,
        coverageStartDate:
          record.coverage_start_date || null,
        coverageEndDate:
          record.coverage_end_date || null,
        lastReportType:
          record.last_report_type_full || null,
        lastReportYear:
          record.last_report_year || null
      },

      financials,

      dataQuality: {
        availableFields:
          Object.keys(financials).length -
          unavailableFields.length,

        unavailableFields,

        missingValuesPreserved: true,
        aggregatedAcrossCommittees: false
      },

      source: 'Federal Election Commission',
      sourceType: 'Committee financial totals',
      sourceUrl,

      retrievedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,

      note:
        'Financial totals are reported at the committee ' +
        'level for the selected two-year cycle. ' +
        'Figures may change following amended filings. ' +
        'Null values indicate unavailable or unmapped data, ' +
        'not zero-dollar amounts. Campaign funds are not ' +
        'personal assets. Independent expenditures by ' +
        'outside organizations are not included.'
    });

  } catch (error) {
    return respond(502, {
      success: false,
      error: 'Unable to retrieve FEC financial records.',
      retryable: true,
      durationMs: Date.now() - startedAt
    });
  }
};
