
const BASE = "https://api.open.fec.gov/v1";

const IDS = [
  "C00000935",
  "C00105668",
  "C00125641",
  "C00876524",
  "C00946111"
];

const fields = [
  "committee_id",
  "name",
  "cycle",
  "cycles",
  "committee_type",
  "designation",
  "organization_type",
  "party"
];

async function get(path, pairs, key) {
  const p = new URLSearchParams([
    ["api_key", key],
    ["per_page", "100"],
    ["page", "1"],
    ...pairs
  ]);

  try {
    const r = await fetch(`${BASE}${path}?${p}`, {
      signal: AbortSignal.timeout(7000)
    });

    if (!r.ok) {
      return {
        status: r.status,
        success: false
      };
    }

    const d = await r.json();

    if (!Array.isArray(d.results)) {
      return {
        status: r.status,
        success: false
      };
    }

    return {
      status: r.status,
      success: true,
      pagination: d.pagination,
      records: d.results.map(x =>
        Object.fromEntries(
          fields.map(f => [f, x[f] ?? null])
        )
      )
    };

  } catch {
    return {
      success: false,
      error: "Upstream request failed or timed out"
    };
  }
}

exports.handler = async (event) => {

  const respond = (statusCode, data) => ({
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    },
    body: JSON.stringify(data)
  });

  if (event.httpMethod !== "GET") {
    return respond(405, {
      success: false
    });
  }

  const key = process.env.FEC_API_KEY;

  if (!key) {
    return respond(500, {
      success: false,
      error: "Missing FEC API key"
    });
  }

  const cycle = Number(
    event.queryStringParameters?.cycle || 2024
  );

  if (![2020, 2024, 2026].includes(cycle)) {
    return respond(400, {
      success: false,
      error: "Use 2020, 2024 or 2026"
    });
  }

  const start = Date.now();

  // STEP 1:
  // Retrieve multiple committee IDs in one request
  // and compare against individual historical records.

  const [bulk, ...history] = await Promise.all([
    get(
      "/committees/",
      [
        ["cycle", String(cycle)],
        ...IDS.map(id => ["committee_id", id])
      ],
      key
    ),

    ...IDS.map(id =>
      get(
        `/committee/${id}/history/${cycle}/`,
        [],
        key
      )
    )
  ]);

  // STEP 2:
  // Compare bulk and historical classifications.

  const comparisons = IDS.map((id, i) => {

    const b = (bulk.records || []).filter(
      x => x.committee_id === id
    );

    const h = (history[i].records || []).filter(
      x =>
        x.committee_id === id &&
        Number(x.cycle) === cycle
    );

    return {
      committeeId: id,

      bulkMatches: b.length,

      historicalMatches: h.length,

      classificationMatches:
        b.length === 1 && h.length === 1
          ? [
              "committee_type",
              "designation",
              "organization_type",
              "party"
            ].every(f => b[0][f] === h[0][f])
          : null,

      bulkRecords: b,

      historicalRecords: h,

      historyStatus: history[i].status ?? null
    };
  });

  // STEP 3:
  // Return diagnostic results.

  return respond(200, {
    success: true,

    probeVersion: "1.0.0",

    cycle,

    requestedIds: IDS,

    bulk,

    comparisons,

    unexpectedIds: (bulk.records || [])
      .filter(x => !IDS.includes(x.committee_id))
      .map(x => x.committee_id),

    durationMs: Date.now() - start,

    note:
      "Diagnostic only; matching samples do not " +
      "prove historical semantics or complete retrieval."
  });
};
