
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

async function fetchFec(path, params = {}) {
  const url = new URL(`${FEC_BASE}${path}`);

  url.searchParams.set(
    'api_key',
    process.env.FEC_API_KEY
  );

  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined) {
      url.searchParams.set(key, String(value));
    }
  }

  const response = await fetch(url, {
    headers: {
      Accept: 'application/json'
    },
    signal: AbortSignal.timeout(8000)
  });

  if (!response.ok) {
    throw new Error(
      `FEC source returned HTTP ${response.status}.`
    );
  }

  const data = await response.json();

  if (!Array.isArray(data.results)) {
    throw new Error('Invalid FEC response.');
  }

  return data;
}

const DESIGNATIONS = {
  P: 'Principal campaign committee',
  A: 'Other authorized committee',
  J: 'Joint fundraising committee',
  D: 'Leadership PAC',
  B: 'Lobbyist/registrant PAC',
  U: 'Unauthorized committee'
};

const OFFICES = {
  H: 'House',
  S: 'Senate',
  P: 'President'
};

exports.handler = async function (event) {
  const startedAt = Date.now();

  if (event.httpMethod !== 'GET') {
    return respond(405, {
      success: false,
      error: 'Method not allowed.'
    });
  }

  const params = event.queryStringParameters || {};

  const candidateId = String(params.candidateId || '')
    .trim()
    .toUpperCase();

  if (!/^[HSP][0-9][A-Z]{2}[0-9]{5}$/.test(candidateId)) {
    return respond(400, {
      success: false,
      error: 'Invalid FEC candidate identifier.'
    });
  }

  const currentYear = new Date().getUTCFullYear();

  const defaultCycle =
    currentYear % 2 === 0
      ? currentYear
      : currentYear + 1;

  const rawCycle = String(params.cycle ?? defaultCycle);
  const cycle = Number(rawCycle);

  if (
    !/^\d{4}$/.test(rawCycle) ||
    !Number.isInteger(cycle) ||
    cycle % 2 !== 0 ||
    cycle < 1980 ||
    cycle > defaultCycle + 2
  ) {
    return respond(400, {
      success: false,
      error: 'Invalid FEC election cycle.'
    });
  }

  const page = Number(params.page ?? 1);

  if (!Number.isSafeInteger(page) || page < 1) {
    return respond(400, {
      success: false,
      error: 'Invalid page number.'
    });
  }

  if (!process.env.FEC_API_KEY) {
    return respond(500, {
      success: false,
      error: 'FEC API key is not configured.'
    });
  }

  const source = 'Federal Election Commission';

  const sourceUrl =
    `https://www.fec.gov/data/candidate/${candidateId}/`;

  try {
    // Step 1: Verify the candidate ID with the FEC.

    const candidateData = await fetchFec(
      `/candidate/${candidateId}/`
    );

    const candidate = candidateData.results.find(
      item => item.candidate_id === candidateId
    );

    if (!candidate) {
      return respond(200, {
        success: true,
        found: false,
        candidateId,
        cycle,
        verifiedWithFec: false,
        committees: [],
        reason: 'Candidate not found in FEC response.',
        source,
        sourceUrl,
        retrievedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt
      });
    }

    // Step 2: Retrieve linked committees.

    const committeeData = await fetchFec(
      `/candidate/${candidateId}/committees/`,
      {
        cycle,
        page,
        per_page: 100
      }
    );

    const committeeMap = new Map();

    for (const committee of committeeData.results) {
      const committeeId = committee.committee_id;

      if (
        typeof committeeId !== 'string' ||
        !/^C[0-9]{8}$/.test(committeeId)
      ) {
        continue;
      }

      const designation = committee.designation || null;

      const record = {
        committeeId,
        name: committee.name || null,
        designation,
        designationLabel:
          DESIGNATIONS[designation] ||
          'Other or unspecified designation',

        committeeType:
          committee.committee_type || null,

        committeeTypeLabel:
          committee.committee_type_full || null,

        party:
          committee.party || null,

        state:
          committee.state || null,

        organizationType:
          committee.organization_type || null,

        cycles:
          Array.isArray(committee.cycles)
            ? committee.cycles
            : [],

        isPrincipal:
          designation === 'P',

        isAuthorized:
          designation === 'P' ||
          designation === 'A',

        fecUrl:
          `https://www.fec.gov/data/committee/${committeeId}/`
      };

      committeeMap.set(committeeId, record);
    }

    const committees = [...committeeMap.values()];

    const principalCommittees = committees.filter(
      committee => committee.isPrincipal
    );

    const authorizedCommittees = committees.filter(
      committee => committee.isAuthorized
    );

    const otherCommittees = committees.filter(
      committee => !committee.isAuthorized
    );

    const pagination = committeeData.pagination || {};

    const totalPages =
      Number.isInteger(pagination.pages)
        ? pagination.pages
        : null;

    const hasMore =
      totalPages === null
        ? null
        : page < totalPages;

    return respond(200, {
      success: true,
      found: true,
      verifiedWithFec: true,

      candidateId,
      cycle,

      candidate: {
        candidateId,
        name: candidate.name || null,

        office: candidate.office || null,

        officeLabel:
          OFFICES[candidate.office] ||
          candidate.office_full ||
          null,

        state: candidate.state || null,
        district: candidate.district ?? null,
        party: candidate.party || null,
        partyLabel: candidate.party_full || null,

        candidateStatus:
          candidate.candidate_status || null,

        electionYears:
          candidate.election_years || [],

        cycles:
          candidate.cycles || [],

        incumbentChallenge:
          candidate.incumbent_challenge || null,

        fecUrl: sourceUrl
      },

      committees,
      principalCommittees,
      authorizedCommittees,
      otherCommittees,

      count: committees.length,

      principalCount:
        principalCommittees.length,

      authorizedCount:
        authorizedCommittees.length,

      otherCount:
        otherCommittees.length,

      pagination: {
        page,
        pageSize: 100,
        totalPages,
        totalRecords: pagination.count ?? null,
        hasMore,
        nextPage: hasMore === true
          ? page + 1
          : null
      },

      complete:
        page === 1 && hasMore === false,

      source,
      sourceUrl,

      retrievedAt:
        new Date().toISOString(),

      durationMs:
        Date.now() - startedAt,

      note:
        'Committee classifications are based on FEC-reported designations. Candidate identifiers are verified against FEC records, but congressional identity matching requires separate validation. Committee designations may change over time. Committee linkage does not establish that all committee funds belong to the candidate. Independent expenditures are not included.'
    });

  } catch (error) {
    return respond(502, {
      success: false,
      candidateId,
      cycle,
      error: 'Unable to retrieve FEC campaign committees.',
      detail: error.message,
      source,
      sourceUrl,
      durationMs: Date.now() - startedAt
    });
  }
};
