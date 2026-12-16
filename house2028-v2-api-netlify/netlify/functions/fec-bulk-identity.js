
const BASE = "https://api.open.fec.gov/v1";

const VERSION = "1.1.0";
const { createCache, initializeBlobs } = require("./lib/fec-identity-cache");
const BATCH_SIZE = 100;
const MAX_IDS = 500;
const MAX_CONCURRENT = 2;
const TIMEOUT_MS = 7000;

const VALID_ID = /^C\d{8}$/;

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

function normalizeIds(input) {

  const raw = Array.isArray(input)
    ? input
    : String(input ?? "").split(",");

  const normalized = raw
    .map(id => String(id).trim().toUpperCase())
    .filter(Boolean);

  const unique = [...new Set(normalized)];

  return {
    requestedCount: normalized.length,
    uniqueCount: unique.length,
    duplicatesRemoved:
      normalized.length - unique.length,

    validIds: unique.filter(
      id => VALID_ID.test(id)
    ),

    invalidIds: unique.filter(
      id => !VALID_ID.test(id)
    )
  };
}

function chunk(items, size) {

  const batches = [];

  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size));
  }

  return batches;
}

function summarizeRecord(record) {

  return {
    committeeId: record.committee_id,
    canonicalName: record.name ?? null,

    reportedCycles: Array.isArray(record.cycles)
      ? record.cycles
      : [],

    generalClassification: {
      committeeType:
        record.committee_type ?? null,

      designation:
        record.designation ?? null,

      organizationType:
        record.organization_type ?? null,

      party:
        record.party ?? null
    },

    identityVerified: true,

    cycleClassificationVerified: false,

    attributionVerified: false,

    identitySource: "fec_bulk_committee_record",

    sourceUrl:
      `https://www.fec.gov/data/committee/${record.committee_id}/`
  };
}

// ========================================
// SINGLE BULK API REQUEST
// ========================================

async function requestBatch(ids, cycle, key) {

  const start = Date.now();

  const params = new URLSearchParams([
    ["api_key", key],
    ["per_page", "100"],
    ["page", "1"],
    ["cycle", String(cycle)],
    ...ids.map(id => ["committee_id", id])
  ]);

  try {

    const response = await fetch(
      `${BASE}/committees/?${params}`,
      {
        signal: AbortSignal.timeout(TIMEOUT_MS)
      }
    );

    if (!response.ok) {

      return {
        success: false,
        requestedIds: ids,
        httpStatus: response.status,

        rateLimited: response.status === 429,

        retryAfter:
          response.headers.get("retry-after"),

        retrievalComplete: false,
        records: [],
        durationMs: Date.now() - start
      };
    }

    const data = await response.json();

    const records = Array.isArray(data.results)
      ? data.results
      : [];

    const pagination = data.pagination || {};

    const retrievalComplete = Boolean(
      Array.isArray(data.results) &&
      pagination.is_count_exact === true &&
      Number(pagination.pages) <= 1 &&
      Number(pagination.count) === records.length
    );

    const requestedSet = new Set(ids);

    const unexpectedIds = records
      .map(record => record.committee_id)
      .filter(id => !requestedSet.has(id));

    const counts = new Map();

    for (const record of records) {

      const id = record.committee_id;

      counts.set(
        id,
        (counts.get(id) || 0) + 1
      );
    }

    const duplicateIds = [...counts.entries()]
      .filter(([, count]) => count > 1)
      .map(([id]) => id);

    const responseIntegrityValid =
      retrievalComplete &&
      unexpectedIds.length === 0 &&
      duplicateIds.length === 0;

    return {
      success: true,
      requestedIds: ids,
      httpStatus: response.status,
      rateLimited: false,
      retryAfter: null,

      retrievalComplete,
      responseIntegrityValid,

      unexpectedIds,
      duplicateIds,

      pagination,
      records,

      durationMs: Date.now() - start
    };

  } catch {

    return {
      success: false,
      requestedIds: ids,
      httpStatus: null,
      rateLimited: false,
      retryAfter: null,
      retrievalComplete: false,
      records: [],
      error: "FEC request failed or timed out",
      durationMs: Date.now() - start
    };
  }
}

// ========================================
// REUSABLE BULK IDENTITY ENGINE
// ========================================

async function resolveBulkIdentities(
  input,
  cycle,
  key
) {

  const start = Date.now();

  const normalized = normalizeIds(input);

  if (normalized.invalidIds.length > 0) {

    throw new Error(
      "Invalid committee identifiers"
    );
  }

  const ids = normalized.validIds;

  if (ids.length === 0 || ids.length > MAX_IDS) {

    throw new Error(
      "Unsupported committee identifier count"
    );
  }

  const cache = createCache("bulk", cycle);
  const cached = await cache.readMany(ids);
  const batches = chunk(ids.filter(id => !cached.has(id)), BATCH_SIZE);

  const results = [];

  let rateLimited = false;

  // Process a bounded number of requests
  // concurrently. Stop launching new batches
  // when rate limiting is detected.

  for (
    let i = 0;
    i < batches.length;
    i += MAX_CONCURRENT
  ) {

    if (rateLimited) break;

    const wave = batches.slice(
      i,
      i + MAX_CONCURRENT
    );

    const responses = await Promise.all(
      wave.map(batch =>
        requestBatch(batch, cycle, key)
      )
    );

    results.push(...responses);

    rateLimited = responses.some(
      result => result.rateLimited
    );
  }

  const identityMap = new Map(cached);
  const processedIds = new Set(cached.keys());
  const missingIds = new Set();
  const unresolvedIds = new Set();

  for (const result of results) {

    for (const id of result.requestedIds) {
      processedIds.add(id);
    }

    // Fail closed when retrieval or
    // response integrity cannot be established.

    if (
      !result.success ||
      !result.responseIntegrityValid
    ) {

      for (const id of result.requestedIds) {
        unresolvedIds.add(id);
      }

      continue;
    }

    const returnedIds = new Set();

    for (const record of result.records) {

      const id = record.committee_id;

      returnedIds.add(id);

      identityMap.set(
        id,
        { ...summarizeRecord(record), status: "identity_verified" }
      );
    }

    for (const id of result.requestedIds) {

      if (!returnedIds.has(id)) {
        missingIds.add(id);
      }
    }
  }

  await cache.writeMany([...identityMap].filter(([id]) => !cached.has(id)));
  const unprocessedIds = ids.filter(
    id => !processedIds.has(id)
  );

  for (const id of unprocessedIds) {
    unresolvedIds.add(id);
  }

  const identities = ids.map(id => {

    if (identityMap.has(id)) {

      return {
        ...identityMap.get(id),
        status: "identity_verified"
      };
    }

    return {
      committeeId: id,
      canonicalName: null,
      reportedCycles: [],
      generalClassification: null,

      identityVerified: false,
      cycleClassificationVerified: false,
      attributionVerified: false,

      status: missingIds.has(id)
        ? "not_found_for_cycle"
        : "lookup_unresolved"
    };
  });

  const verifiedCount = identityMap.size;

  const retrievalComplete =
    unprocessedIds.length === 0 &&
    results.every(result =>
      result.success &&
      result.responseIntegrityValid
    );

  const identityResolutionComplete =
    retrievalComplete &&
    verifiedCount === ids.length;

  const coveragePercent = Number(
    (
      verifiedCount /
      ids.length *
      100
    ).toFixed(2)
  );

  return {
    success: true,

    bulkIdentityVersion: VERSION,

    cycle,

    status: rateLimited
      ? "rate_limited"
      : !retrievalComplete
        ? "retrieval_incomplete"
        : identityResolutionComplete
          ? "identities_resolved"
          : "identities_partially_resolved",

    summary: {
      requestedCount:
        normalized.requestedCount,

      uniqueRequestedCount:
        ids.length,

      duplicatesRemoved:
        normalized.duplicatesRemoved,

      verifiedCount,

      missingForCycleCount:
        missingIds.size,

      unresolvedCount:
        unresolvedIds.size,

      identityCoveragePercent:
        coveragePercent
    },

    retrieval: {
      batchSize: BATCH_SIZE,

      maxConcurrentRequests:
        MAX_CONCURRENT,

      plannedBatches: batches.length,

      attemptedBatches: results.length,

      apiRequestsMade: results.length,

      successfulBatches:
        results.filter(result =>
          result.success &&
          result.responseIntegrityValid
        ).length,

      rateLimited,

      retryAfter:
        results.find(
          result => result.rateLimited
        )?.retryAfter ?? null,

      retrievalComplete,

      unprocessedIds
    },

    cache: cache.stats(),
    missingIds: [...missingIds],

    unresolvedIds: [...unresolvedIds],

    batchDiagnostics: results.map(
      result => ({
        requestedCount:
          result.requestedIds.length,

        returnedCount:
          result.records.length,

        httpStatus:
          result.httpStatus,

        success:
          result.success,

        retrievalComplete:
          result.retrievalComplete,

        responseIntegrityValid:
          result.responseIntegrityValid ?? false,

        unexpectedIds:
          result.unexpectedIds ?? [],

        duplicateIds:
          result.duplicateIds ?? [],

        rateLimited:
          result.rateLimited,

        durationMs:
          result.durationMs
      })
    ),

    identities,

    dataQuality: {
      localIdentifierValidation: true,
      identifierDeduplication: true,
      responseIntegrityValidation: true,
      historicalClassificationVerified: false,
      persistentCacheEnabled: cache.enabled,
      transactionAttributionVerified: false,
      contributorRankingsReady: false
    },

    identityResolutionComplete,

    complete: false,

    source: "Federal Election Commission",

    retrievedAt: new Date().toISOString(),

    durationMs: Date.now() - start,

    note:
      "Bulk records verify general committee " +
      "identities. They do not establish " +
      "historical classification or original " +
      "funding attribution."
  };
}

// ========================================
// NETLIFY FUNCTION
// ========================================

exports.handler = async (event) => {
  initializeBlobs(event);

  if (event.httpMethod !== "GET") {

    return respond(405, {
      success: false,
      error: "Method not allowed"
    });
  }

  const query =
    event.queryStringParameters || {};

  const cycle = Number(query.cycle);

  const year = new Date().getUTCFullYear();

  const currentCycle =
    year % 2 === 0 ? year : year + 1;

  if (
    !Number.isInteger(cycle) ||
    cycle % 2 !== 0 ||
    cycle < 1980 ||
    cycle > currentCycle + 2
  ) {

    return respond(400, {
      success: false,
      error: "Invalid election cycle"
    });
  }

  const normalized = normalizeIds(
    query.committeeIds ??
    query.committeeId ??
    ""
  );

  if (normalized.invalidIds.length > 0) {

    return respond(400, {
      success: false,
      error: "Invalid FEC committee identifiers",
      invalidIds: normalized.invalidIds
    });
  }

  if (
    normalized.validIds.length === 0 ||
    normalized.validIds.length > MAX_IDS
  ) {

    return respond(400, {
      success: false,

      error:
        `Provide between 1 and ${MAX_IDS} ` +
        "unique committee identifiers"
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

    const result = await resolveBulkIdentities(
      query.committeeIds ??
      query.committeeId,
      cycle,
      key
    );

    return respond(200, result);

  } catch {

    return respond(500, {
      success: false,
      error: "Unexpected bulk identity failure"
    });
  }
};

// Internal export for future ledger integration.

exports.resolveBulkIdentities =
  resolveBulkIdentities;
