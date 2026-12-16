
const BASE = "https://api.open.fec.gov/v1";
const VERSION = "1.0.0";

const VALID_ID = /^C\d{8}$/;

const COMPARISON_FIELDS = [
  "name",
  "committee_type",
  "designation",
  "organization_type",
  "party"
];

const HISTORICAL_IDS = [
  "C00000935",
  "C00105668",
  "C00125641",
  "C00876524",
  "C00946111"
];

function respond(statusCode, data) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    },
    body: JSON.stringify(data)
  };
}

async function requestFec(path, pairs, key) {
  const start = Date.now();

  const params = new URLSearchParams([
    ["api_key", key],
    ["per_page", "100"],
    ["page", "1"],
    ...pairs
  ]);

  try {
    const response = await fetch(
      `${BASE}${path}?${params}`,
      {
        signal: AbortSignal.timeout(7000)
      }
    );

    if (!response.ok) {
      return {
        success: false,
        httpStatus: response.status,
        retryAfter:
          response.headers.get("retry-after"),
        durationMs: Date.now() - start,
        records: [],
        pagination: null
      };
    }

    const data = await response.json();

    return {
      success: Array.isArray(data.results),
      httpStatus: response.status,
      durationMs: Date.now() - start,
      records: Array.isArray(data.results)
        ? data.results
        : [],
      pagination: data.pagination || null
    };

  } catch {
    return {
      success: false,
      httpStatus: null,
      error: "FEC request failed or timed out",
      durationMs: Date.now() - start,
      records: [],
      pagination: null
    };
  }
}

function retrievalComplete(result) {
  const p = result.pagination;

  return Boolean(
    result.success &&
    p &&
    p.is_count_exact === true &&
    Number(p.pages) <= 1 &&
    Number(p.count) === result.records.length
  );
}

function summarizeRecord(record) {
  return {
    committeeId: record.committee_id ?? null,
    name: record.name ?? null,
    cycle: record.cycle ?? null,
    cycles: record.cycles ?? [],
    committeeType: record.committee_type ?? null,
    designation: record.designation ?? null,
    organizationType:
      record.organization_type ?? null,
    party: record.party ?? null
  };
}

async function bulkLookup(ids, cycle, key) {
  return requestFec(
    "/committees/",
    [
      ["cycle", String(cycle)],
      ...ids.map(id => ["committee_id", id])
    ],
    key
  );
}

function analyzeBulk(ids, result) {
  const requested = [...new Set(ids)];

  const returned = result.records.map(
    r => r.committee_id ?? null
  );

  const uniqueReturned = [...new Set(returned)];

  const missing = requested.filter(
    id => !uniqueReturned.includes(id)
  );

  const unexpected = uniqueReturned.filter(
    id => !requested.includes(id)
  );

  const duplicates = uniqueReturned.filter(
    id => returned.filter(x => x === id).length > 1
  );

  const matched = requested.filter(
    id => uniqueReturned.includes(id)
  );

  const complete = retrievalComplete(result);

  return {
    success: result.success,
    httpStatus: result.httpStatus,
    retryAfter: result.retryAfter ?? null,
    error: result.error ?? null,

    requestedCount: ids.length,
    uniqueRequestedCount: requested.length,
    returnedCount: returned.length,
    uniqueReturnedCount: uniqueReturned.length,
    matchedCount: matched.length,

    matchPercent: requested.length
      ? Number(
          (
            matched.length /
            requested.length *
            100
          ).toFixed(2)
        )
      : null,

    missingIds: missing,
    unexpectedIds: unexpected,
    duplicateReturnedIds: duplicates,

    pagination: result.pagination,
    retrievalComplete: complete,

    exactRequestedSetMatch:
      complete &&
      missing.length === 0 &&
      unexpected.length === 0 &&
      duplicates.length === 0,

    durationMs: result.durationMs
  };
}

// ========================================
// MODE 1: BULK CAPACITY
// ========================================

async function capacityTest(size, cycle, key) {

  // Discover actual FEC committee identifiers.

  const discovery = await requestFec(
    "/committees/",
    [["cycle", String(cycle)]],
    key
  );

  if (!discovery.success) {
    return {
      success: false,
      stage: "committee_discovery",
      httpStatus: discovery.httpStatus,
      error: discovery.error ?? null,
      durationMs: discovery.durationMs
    };
  }

  const availableIds = [
    ...new Set(
      discovery.records
        .map(r => r.committee_id)
        .filter(id =>
          typeof id === "string" &&
          VALID_ID.test(id)
        )
    )
  ];

  if (availableIds.length < size) {
    return {
      success: false,
      stage: "committee_discovery",
      requestedSize: size,
      availableIds: availableIds.length,
      error: "Insufficient unique committee IDs"
    };
  }

  const ids = availableIds.slice(0, size);

  const bulk = await bulkLookup(
    ids,
    cycle,
    key
  );

  const analysis = analyzeBulk(ids, bulk);

  return {
    success: bulk.success,
    mode: "capacity",
    cycle,
    batchSize: size,

    discovery: {
      httpStatus: discovery.httpStatus,
      availableUniqueIds: availableIds.length,
      durationMs: discovery.durationMs,
      pagination: discovery.pagination
    },

    requestedIds: ids,

    bulk: analysis,

    sampleRecords: bulk.records
      .slice(0, 5)
      .map(summarizeRecord),

    apiRequestsMade: 2,

    passed: analysis.exactRequestedSetMatch,

    note:
      "Capacity test uses IDs discovered from " +
      "the same FEC cycle-filtered committee endpoint. " +
      "This does not establish historical classification."
  };
}

// ========================================
// MODE 2: HISTORICAL COMPARISON
// ========================================

async function historicalTest(cycle, key) {

  const ids = HISTORICAL_IDS;

  const [bulk, ...histories] = await Promise.all([
    bulkLookup(ids, cycle, key),

    ...ids.map(id =>
      requestFec(
        `/committee/${id}/history/${cycle}/`,
        [],
        key
      )
    )
  ]);

  const comparisons = ids.map((id, index) => {

    const general = bulk.records.filter(
      r => r.committee_id === id
    );

    const history = histories[index];

    const historical = history.records.filter(
      r =>
        r.committee_id === id &&
        Number(r.cycle) === cycle
    );

    const comparable =
      retrievalComplete(bulk) &&
      retrievalComplete(history) &&
      general.length === 1 &&
      historical.length === 1;

    const differences = comparable
      ? COMPARISON_FIELDS
          .filter(field =>
            (general[0][field] ?? null) !==
            (historical[0][field] ?? null)
          )
          .map(field => ({
            field,
            bulkValue:
              general[0][field] ?? null,
            historicalValue:
              historical[0][field] ?? null
          }))
      : [];

    const classificationDifferences =
      differences.filter(
        item => item.field !== "name"
      );

    return {
      committeeId: id,

      bulkMatches: general.length,
      historicalMatches: historical.length,

      historicalHttpStatus:
        history.httpStatus,

      historicalRetrievalComplete:
        retrievalComplete(history),

      comparable,

      nameMatches: comparable
        ? !differences.some(
            item => item.field === "name"
          )
        : null,

      classificationMatches: comparable
        ? classificationDifferences.length === 0
        : null,

      differences,

      bulkRecord: general.length === 1
        ? summarizeRecord(general[0])
        : null,

      historicalRecord: historical.length === 1
        ? summarizeRecord(historical[0])
        : null
    };
  });

  const comparable = comparisons.filter(
    item => item.comparable
  );

  return {
    success:
      bulk.success &&
      histories.every(r => r.success),

    mode: "historical",
    cycle,

    bulk: analyzeBulk(ids, bulk),

    comparisons,

    summary: {
      requestedCommittees: ids.length,

      comparableCommittees:
        comparable.length,

      nameDifferences:
        comparable.filter(
          x => x.nameMatches === false
        ).length,

      classificationDifferences:
        comparable.filter(
          x => x.classificationMatches === false
        ).length,

      historicalAbsences:
        comparisons.filter(
          x =>
            x.historicalRetrievalComplete &&
            x.historicalMatches === 0
        ).length,

      bulkRecordsWithExplicitCycle:
        bulk.records.filter(
          r => Number(r.cycle) === cycle
        ).length,

      historicalSemanticsEstablished: false
    },

    apiRequestsMade: 1 + ids.length,

    note:
      "Matching samples do not establish that " +
      "the bulk endpoint returns historical snapshots."
  };
}

// ========================================
// MODE 3: EDGE CASES
// ========================================

async function edgeTest(cycle, key) {

  const knownId = "C00000935";

  // Syntactically valid candidate for a missing ID.
  // Its absence must be confirmed by the API.
  const possibleMissingId = "C99999999";

  const malformedId = "INVALID";

  const duplicateInput = [
    knownId,
    knownId,
    possibleMissingId
  ];

  const [mixed, malformed] = await Promise.all([

    bulkLookup(
      duplicateInput,
      cycle,
      key
    ),

    bulkLookup(
      [knownId, malformedId],
      cycle,
      key
    )
  ]);

  const mixedAnalysis = analyzeBulk(
    duplicateInput,
    mixed
  );

  return {
    success: true,
    mode: "edge",
    cycle,

    duplicateAndMissingTest: {
      input: duplicateInput,

      duplicateInputCount:
        duplicateInput.length -
        new Set(duplicateInput).size,

      result: mixedAnalysis,

      knownIdReturned:
        mixed.records.some(
          r => r.committee_id === knownId
        ),

      possibleMissingIdAbsent:
        retrievalComplete(mixed) &&
        !mixed.records.some(
          r =>
            r.committee_id === possibleMissingId
        ),

      missingIdConfirmedForCycle:
        retrievalComplete(mixed) &&
        mixed.records.some(
          r => r.committee_id === knownId
        ) &&
        !mixed.records.some(
          r =>
            r.committee_id === possibleMissingId
        )
    },

    malformedIdentifierTest: {
      input: [knownId, malformedId],

      result: analyzeBulk(
        [knownId, malformedId],
        malformed
      ),

      rejectedByFec:
        [400, 422].includes(
          malformed.httpStatus
        ),

      locallyValid:
        VALID_ID.test(malformedId)
    },

    apiRequestsMade: 2,

    note:
      "Malformed input is deliberately sent to " +
      "the FEC for diagnostic purposes only. " +
      "Production functions must validate IDs locally."
  };
}

// ========================================
// NETLIFY HANDLER
// ========================================

exports.handler = async (event) => {

  const start = Date.now();

  if (event.httpMethod !== "GET") {
    return respond(405, {
      success: false,
      error: "Method not allowed"
    });
  }

  const query =
    event.queryStringParameters || {};

  const mode = query.mode || "capacity";

  const cycle = Number(
    query.cycle ?? 2026
  );

  const size = Number(
    query.size ?? 10
  );

  if (!["capacity", "historical", "edge"]
      .includes(mode)) {
    return respond(400, {
      success: false,
      error: "Invalid diagnostic mode"
    });
  }

  if (
    !Number.isInteger(cycle) ||
    ![2020, 2024, 2026].includes(cycle)
  ) {
    return respond(400, {
      success: false,
      error: "Use 2020, 2024 or 2026"
    });
  }

  if (
    mode === "capacity" &&
    ![10, 25, 50, 100].includes(size)
  ) {
    return respond(400, {
      success: false,
      error: "Use batch size 10, 25, 50 or 100"
    });
  }

  const key = process.env.FEC_API_KEY;

  if (!key) {
    return respond(500, {
      success: false,
      error: "Missing FEC API key"
    });
  }

  try {

    let result;

    if (mode === "capacity") {
      result = await capacityTest(
        size,
        cycle,
        key
      );
    }

    if (mode === "historical") {
      result = await historicalTest(
        cycle,
        key
      );
    }

    if (mode === "edge") {
      result = await edgeTest(
        cycle,
        key
      );
    }

    return respond(
      result.success ? 200 : 502,
      {
        stressVersion: VERSION,
        ...result,
        totalDurationMs: Date.now() - start,
        retrievedAt: new Date().toISOString()
      }
    );

  } catch {
    return respond(500, {
      success: false,
      stressVersion: VERSION,
      error: "Unexpected diagnostic failure",
      totalDurationMs: Date.now() - start
    });
  }
};
