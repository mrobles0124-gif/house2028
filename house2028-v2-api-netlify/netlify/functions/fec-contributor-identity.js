
const VERSION = "1.1.0";
const { createCache, initializeBlobs } = require("./lib/fec-identity-cache");
const FEC_BASE = "https://api.open.fec.gov/v1";
const MAX_IDS = 5;
const REQUEST_TIMEOUT_MS = 7000;

const COMMITTEE_TYPES = {
  C: "communication_cost",
  D: "delegate_committee",
  E: "electioneering_communication",
  H: "house_campaign_committee",
  I: "independent_expenditure_filer",
  N: "political_action_committee",
  O: "super_pac",
  P: "presidential_campaign_committee",
  Q: "political_action_committee",
  S: "senate_campaign_committee",
  U: "single_candidate_independent_expenditure",
  V: "hybrid_pac",
  W: "hybrid_pac",
  X: "political_party_committee",
  Y: "political_party_committee",
  Z: "national_party_non_federal_account"
};

const DESIGNATIONS = {
  A: "authorized_committee",
  B: "lobbyist_registrant_pac",
  D: "leadership_pac",
  J: "joint_fundraising_committee",
  P: "principal_campaign_committee",
  U: "unauthorized_committee"
};

function respond(statusCode, payload) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    },
    body: JSON.stringify(payload)
  };
}

function clean(value) {
  if (value === null || value === undefined) {
    return null;
  }

  const text = String(value).trim();
  return text || null;
}

function normalizeId(value) {
  return String(value || "").trim().toUpperCase();
}

function validId(value) {
  return /^C\d{8}$/.test(value);
}

function validCycle(value) {
  const year = new Date().getUTCFullYear();
  const currentCycle = year % 2 === 0
    ? year
    : year + 1;

  return (
    Number.isInteger(value) &&
    value >= 1980 &&
    value <= currentCycle + 2 &&
    value % 2 === 0
  );
}

function fecUrl(committeeId) {
  return `https://www.fec.gov/data/committee/${committeeId}/`;
}

async function requestFec(path, apiKey) {
  const url = new URL(`${FEC_BASE}${path}`);

  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("per_page", "100");
  url.searchParams.set("page", "1");

  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS
  );

  try {
    const response = await fetch(url.toString(), {
      signal: controller.signal,
      headers: {
        Accept: "application/json"
      }
    });

    if (!response.ok) {
      return {
        success: false,
        statusCode: response.status,
        results: [],
        pagination: null,
        error: `FEC returned HTTP ${response.status}`
      };
    }

    const data = await response.json();

    if (!Array.isArray(data.results)) {
      return {
        success: false,
        statusCode: 502,
        results: [],
        pagination: null,
        error: "Unexpected FEC response structure."
      };
    }

    return {
      success: true,
      statusCode: response.status,
      results: data.results,
      pagination: data.pagination || null,
      error: null
    };

  } catch (error) {
    return {
      success: false,
      statusCode: null,
      results: [],
      pagination: null,
      error: error.name === "AbortError"
        ? "FEC request timed out."
        : "FEC request failed."
    };

  } finally {
    clearTimeout(timer);
  }
}

function classify(record) {
  if (!record) return null;

  const typeCode = clean(record.committee_type);
  const designationCode = clean(record.designation);
  const organizationCode = clean(record.organization_type);

  return {
    committeeTypeCode: typeCode,

    committeeTypeLabel:
      clean(record.committee_type_full),

    committeeCategory:
      COMMITTEE_TYPES[typeCode] || "unknown",

    designationCode,

    designationLabel:
      clean(record.designation_full),

    designationCategory:
      DESIGNATIONS[designationCode] || "unknown",

    organizationTypeCode: organizationCode,

    organizationTypeLabel:
      clean(record.organization_type_full),

    isSuperPac:
      typeCode === null ? null : typeCode === "O",

    isHybridPac:
      typeCode === null
        ? null
        : ["V", "W"].includes(typeCode),

    isPoliticalParty:
      typeCode === null
        ? null
        : ["X", "Y", "Z"].includes(typeCode),

    isLeadershipPac:
      designationCode === null
        ? null
        : designationCode === "D",

    isJointFundraisingCommittee:
      designationCode === null
        ? null
        : designationCode === "J",

    isAuthorizedCommittee:
      designationCode === null
        ? null
        : ["A", "P"].includes(designationCode)
  };
}

function summarizeRecord(record) {
  if (!record) return null;

  return {
    committeeId: clean(record.committee_id),
    name: clean(record.name),
    cycle: record.cycle ?? null,
    party: clean(record.party),
    partyLabel: clean(record.party_full),
    state: clean(record.state),

    candidateIds: Array.isArray(record.candidate_ids)
      ? record.candidate_ids
      : [],

    firstFileDate: record.first_file_date ?? null,
    lastFileDate: record.last_file_date ?? null,

    classification: classify(record)
  };
}

function fullyRetrieved(response) {
  if (!response.success) return false;

  const pagination = response.pagination;

  if (!pagination) return false;

  return (
    Number(pagination.pages) <= 1 &&
    Number(pagination.count) === response.results.length &&
    pagination.is_count_exact !== false
  );
}

async function resolveCommittee(
  committeeId,
  cycle,
  apiKey
) {
  const [currentResponse, historyResponse] =
    await Promise.all([
      requestFec(
        `/committee/${committeeId}/`,
        apiKey
      ),

      requestFec(
        `/committee/${committeeId}/history/${cycle}/`,
        apiKey
      )
    ]);

  const currentMatches =
    currentResponse.results.filter(
      record =>
        normalizeId(record.committee_id) === committeeId
    );

  const historicalMatches =
    historyResponse.results.filter(
      record =>
        normalizeId(record.committee_id) === committeeId &&
        Number(record.cycle) === cycle
    );

  const currentRecord =
    fullyRetrieved(currentResponse) &&
    currentMatches.length === 1
      ? currentMatches[0]
      : null;

  const historicalRecord =
    fullyRetrieved(historyResponse) &&
    historicalMatches.length === 1
      ? historicalMatches[0]
      : null;

  const identityVerified =
    Boolean(currentRecord || historicalRecord);

  const historicalClassification =
    classify(historicalRecord);

  const cycleClassificationVerified =
    Boolean(
      historicalRecord &&
      historicalClassification &&
      historicalClassification.committeeCategory !== "unknown"
    );

  const warnings = [];

  let status;

  if (identityVerified && cycleClassificationVerified) {
    status = "identity_and_cycle_resolved";

  } else if (identityVerified) {
    status = "identity_resolved_cycle_unverified";

  } else if (
    currentMatches.length > 1 ||
    historicalMatches.length > 1
  ) {
    status = "ambiguous_identity";

  } else if (
    (
      currentResponse.statusCode === 404 ||
      (
        fullyRetrieved(currentResponse) &&
        currentMatches.length === 0
      )
    ) &&
    (
      historyResponse.statusCode === 404 ||
      (
        fullyRetrieved(historyResponse) &&
        historicalMatches.length === 0
      )
    )
  ) {
    status = "not_found";

  } else {
    status = "identity_unavailable";
  }

  if (!identityVerified) {
    warnings.push(
      "A unique official committee identity was not established."
    );
  }

  if (!cycleClassificationVerified) {
    warnings.push(
      "Committee classification for the requested cycle was not established."
    );
  }

  if (currentMatches.length > 1) {
    warnings.push(
      "Multiple current committee records were returned."
    );
  }

  if (historicalMatches.length > 1) {
    warnings.push(
      "Multiple historical committee records were returned."
    );
  }

  if (!currentResponse.success) {
    warnings.push(
      `Current record: ${currentResponse.error}`
    );
  }

  if (!historyResponse.success) {
    warnings.push(
      `Historical record: ${historyResponse.error}`
    );
  }

  const currentClassification =
    classify(currentRecord);

  const classificationChanged =
    currentClassification && historicalClassification
      ? (
          currentClassification.committeeTypeCode !==
          historicalClassification.committeeTypeCode ||

          currentClassification.designationCode !==
          historicalClassification.designationCode ||

          currentClassification.organizationTypeCode !==
          historicalClassification.organizationTypeCode
        )
      : null;

  const canonicalName =
    clean(currentRecord?.name) ||
    clean(historicalRecord?.name);

  const knownNames = [
    ...new Set(
      [
        clean(currentRecord?.name),
        clean(historicalRecord?.name)
      ].filter(Boolean)
    )
  ];

  return {
    committeeId,
    cycle,
    status,

    canonicalName,

    canonicalNameSource:
      clean(currentRecord?.name)
        ? "current_fec_record"
        : clean(historicalRecord?.name)
          ? "historical_fec_record"
          : null,

    historicalName:
      clean(historicalRecord?.name),

    knownNames,

    identityVerified,
    cycleClassificationVerified,

    currentRecord:
      summarizeRecord(currentRecord),

    historicalRecord:
      summarizeRecord(historicalRecord),

    classificationForCycle:
      historicalClassification,

    classificationChanged,

    attributionVerified: false,

    retrieval: {
      current: {
        success: currentResponse.success,
        statusCode: currentResponse.statusCode,
        matchingRecords: currentMatches.length,
        complete: fullyRetrieved(currentResponse)
      },

      historical: {
        success: historyResponse.success,
        statusCode: historyResponse.statusCode,
        matchingRecords: historicalMatches.length,
        complete: fullyRetrieved(historyResponse)
      }
    },

    warnings,

    sourceUrl: fecUrl(committeeId)
  };
}

exports.handler = async function (event) {
  initializeBlobs(event);
  const startedAt = Date.now();

  if (event.httpMethod !== "GET") {
    return respond(405, {
      success: false,
      error: "Method not allowed."
    });
  }

  const params = event.queryStringParameters || {};

  const cycle = Number(params.cycle);

  if (!validCycle(cycle)) {
    return respond(400, {
      success: false,
      error: "Invalid reporting cycle."
    });
  }

  const rawIds = String(
    params.committeeIds ||
    params.committeeId ||
    ""
  );

  const requestedIds = rawIds
    .split(",")
    .map(normalizeId)
    .filter(Boolean);

  if (
    requestedIds.length === 0 ||
    requestedIds.some(id => !validId(id))
  ) {
    return respond(400, {
      success: false,
      error: "Invalid FEC committee identifier."
    });
  }

  const committeeIds = [...new Set(requestedIds)];

  if (committeeIds.length > MAX_IDS) {
    return respond(400, {
      success: false,
      error: `Maximum ${MAX_IDS} unique committee IDs per request.`
    });
  }

  const apiKey = process.env.FEC_API_KEY;

  if (!apiKey) {
    return respond(500, {
      success: false,
      error: "FEC API key is not configured."
    });
  }

  try {
    const cache = createCache("historical", cycle);
    const cached = await cache.readMany(committeeIds);
    const identities = await Promise.all(
      committeeIds.map(
        committeeId =>
          cached.get(committeeId) || resolveCommittee(
            committeeId,
            cycle,
            apiKey
          )
      )
    );

    await cache.writeMany(identities.filter(item => !cached.has(item.committeeId)).map(item => [item.committeeId, item]));
    const verifiedCount = identities.filter(
      item => item.identityVerified
    ).length;

    const cycleVerifiedCount = identities.filter(
      item => item.cycleClassificationVerified
    ).length;

    const statusCounts = {};

    for (const item of identities) {
      statusCounts[item.status] =
        (statusCounts[item.status] || 0) + 1;
    }

    return respond(200, {
      success: true,

      identityVersion: VERSION,

      cycle,

      status:
        cycleVerifiedCount === committeeIds.length
          ? "all_identities_and_cycles_resolved"
          : verifiedCount === committeeIds.length
            ? "identities_resolved"
            : verifiedCount > 0
              ? "partially_resolved"
              : "unresolved",

      identities,
      cache: cache.stats(),

      summary: {
        requestedCount: requestedIds.length,
        uniqueCommitteeCount: committeeIds.length,

        duplicateRequestsRemoved:
          requestedIds.length - committeeIds.length,

        verifiedIdentityCount: verifiedCount,

        unresolvedIdentityCount:
          committeeIds.length - verifiedCount,

        verifiedCycleClassificationCount:
          cycleVerifiedCount,

        unresolvedCycleClassificationCount:
          committeeIds.length - cycleVerifiedCount,

        identityCoveragePercent:
          Number(
            (
              verifiedCount /
              committeeIds.length *
              100
            ).toFixed(2)
          ),

        statusCounts
      },

      dataQuality: {
        officialCommitteeLookupPerformed: cached.size < committeeIds.length,
        persistentCacheEnabled: cache.enabled,

        allCommitteeIdentitiesVerified:
          verifiedCount === committeeIds.length,

        allCycleClassificationsVerified:
          cycleVerifiedCount === committeeIds.length,

        historicalClassificationUsed: true,
        nameBasedMatchingPerformed: false,
        missingIdentifiersResolved: false,
        transactionAttributionVerified: false,
        transactionAmendmentReconciliationComplete: false,
        financialIdentityCoverageCalculated: false,
        contributorRankingsReady: false,
        independentExpendituresIncluded: false
      },

      identityResolutionComplete:
        verifiedCount === committeeIds.length &&
        cycleVerifiedCount === committeeIds.length,

      complete: false,

      source: "Federal Election Commission",

      retrievedAt: new Date().toISOString(),

      durationMs: Date.now() - startedAt,

      note:
        "Identity verification establishes that a reported committee identifier matches an official FEC record. It does not establish original funding source, transaction attribution, earmark attribution or verified contribution totals. Historical classification is not inferred from current classification."
    });

  } catch (error) {
    return respond(500, {
      success: false,
      error: "Committee identity resolution failed."
    });
  }
};
