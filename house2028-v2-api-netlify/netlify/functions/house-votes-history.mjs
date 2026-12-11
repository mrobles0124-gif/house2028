const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control':
        status === 200 && body.partial === false
          ? 'public, max-age=0, s-maxage=300'
          : 'no-store'
    }
  });

export default async (request) => {
  const startedAt = Date.now();

  if (request.method !== 'GET') {
    return json({
      error: 'Method not allowed.'
    }, 405);
  }

  const url = new URL(request.url);

  const bioguideId = (
    url.searchParams.get('bioguideId') || ''
  ).trim().toUpperCase();

  const year = Number(
    url.searchParams.get('year') || 2026
  );

  const offset = Number(
    url.searchParams.get('offset') || 0
  );
const cursorProvided =
  url.searchParams.has('beforeRollCall');

const beforeRollCall = cursorProvided
  ? Number(url.searchParams.get('beforeRollCall'))
  : null;
  const pageSize = 8;
  const maxConcurrentChecks = 4;

  // Validate member ID.
  if (!/^[A-Z][0-9]{6}$/.test(bioguideId)) {
    return json({
      error: 'Invalid congressional BioGuide ID.'
    }, 400);
  }

  // Validate voting year.
  if (
    !Number.isInteger(year) ||
    year < 1990 ||
    year > new Date().getFullYear()
  ) {
    return json({
      error: 'Invalid voting year.'
    }, 400);
  }

  // Validate pagination.
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 10000 ||
    offset % pageSize !== 0
  ) {
    return json({
      error: 'Invalid voting-history offset.'
    }, 400);
  }
// Validate cursor-based pagination.
if (
  cursorProvided &&
  (
    !Number.isSafeInteger(beforeRollCall) ||
    beforeRollCall < 1
  )
) {
  return json({
    error: 'Invalid beforeRollCall cursor.'
  }, 400);
}

// Prevent conflicting pagination parameters.
if (
  cursorProvided &&
  url.searchParams.has('offset')
) {
  return json({
    error: 'Use either offset or beforeRollCall, not both.'
  }, 400);
}
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    20000
  );

  // Reuse our existing Netlify functions.
  const getFunctionData = async (
    functionName,
    params
  ) => {
    const endpoint = new URL(
      `/.netlify/functions/${functionName}`,
      url.origin
    );

    for (const [key, value] of Object.entries(params)) {
      endpoint.searchParams.set(
        key,
        String(value)
      );
    }

    const response = await fetch(endpoint, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json'
      }
    });

    if (!response.ok) {
      throw new Error(
        `${functionName} returned HTTP ${response.status}.`
      );
    }

    const data = await response.json();

    if (data.success !== true) {
      throw new Error(
        data.error || `${functionName} failed.`
      );
    }

    return data;
  };

  try {
    // Step 1: Retrieve the official roll-call index.
    const indexData = await getFunctionData(
  'house-votes-index',
  cursorProvided
    ? {
        year,
        beforeRollCall
      }
    : {
        year,
        offset
      }
);

    if (
      !Array.isArray(indexData.rollCalls) ||
      indexData.rollCalls.length > pageSize ||
      indexData.rollCalls.some(
        number =>
          !Number.isSafeInteger(number) ||
          number < 1
      )
    ) {
      throw new Error(
        'Invalid roll-call index response.'
      );
    }

    const rollCalls = [
      ...new Set(indexData.rollCalls)
    ].sort((a, b) => b - a);

    const votes = [];
    const failedRollCalls = [];
    const unmatchedRollCalls = [];

    // Step 2: Retrieve one individual voting record.
    const checkVote = async (rollCall) => {
      try {
        const data = await getFunctionData(
          'house-votes-xml',
          {
            bioguideId,
            year,
            rollCall
          }
        );

        if (data.found === false) {
          return {
            status: 'not-found',
            rollCall
          };
        }

        if (
          data.found !== true ||
          !data.member ||
          !data.vote ||
          data.member.bioguideId !== bioguideId ||
          Number(data.vote.rollCallNumber) !== rollCall ||
          Number(data.vote.year) !== year
        ) {
          throw new Error(
            'Voting record identity mismatch.'
          );
        }

        const record = data.vote;

        // Normalize legislation identifiers.
        const legislation = String(
          record.legislation || ''
        ).trim();

        const legislationMatch =
          legislation.match(
            /^([A-Z.\s]+)\s*(\d+)$/i
          );

        const legislationType = legislationMatch
          ? legislationMatch[1]
              .replace(/[^A-Z]/gi, '')
              .toUpperCase()
          : null;

        const legislationNumber = legislationMatch
          ? legislationMatch[2]
          : null;

        // Normalize the official voting date.
        const parsedDate = Date.parse(
          record.date || ''
        );

        const normalizedDate =
          Number.isFinite(parsedDate)
            ? new Date(parsedDate)
                .toISOString()
                .slice(0, 10)
            : null;

        return {
          status: 'found',

          vote: {
            congress: record.congress,
            session: record.session,
            year,
            rollCallNumber: rollCall,

            date: normalizedDate,
            officialDate: record.date || null,

            position: record.position,
            title: record.title || null,
            question: record.question,
            result: record.result,
            voteType: record.voteType || null,

            legislation,
            legislationType,
            legislationNumber,

            sourceUrl: data.sourceUrl
          }
        };

      } catch (error) {
        return {
          status: 'failed',
          rollCall,
          error: error?.message || 'Unknown error'
        };
      }
    };

    // Step 3: Process four records concurrently.
    for (
      let i = 0;
      i < rollCalls.length;
      i += maxConcurrentChecks
    ) {
      const batch = rollCalls.slice(
        i,
        i + maxConcurrentChecks
      );

      const results = await Promise.all(
        batch.map(checkVote)
      );

      for (const result of results) {
        if (result.status === 'found') {
          votes.push(result.vote);

        } else if (
          result.status === 'not-found'
        ) {
          unmatchedRollCalls.push(
            result.rollCall
          );

        } else {
          failedRollCalls.push({
            rollCallNumber: result.rollCall,
            error: result.error
          });
        }
      }
    }

    // Step 4: Guarantee descending order.
    votes.sort(
      (a, b) =>
        b.rollCallNumber - a.rollCallNumber
    );

    const partial =
      failedRollCalls.length > 0;

    // Preserve the original offset behavior.
const nextOffset = cursorProvided
  ? null
  : partial
    ? offset
    : indexData.pagination?.nextOffset ?? null;

// Establish a stable retry boundary.
const retryBeforeRollCall =
  partial && rollCalls.length > 0
    ? cursorProvided
      ? beforeRollCall
      : rollCalls[0] + 1
    : null;

// Do not advance the cursor if records failed.
const nextBeforeRollCall = partial
  ? retryBeforeRollCall
  : indexData.pagination?.nextBeforeRollCall ?? null;
    // Step 5: Return the combined response.
    return json({
      success: true,

      bioguideId,
      year,

      congress:
        votes[0]?.congress ?? null,

      session:
        votes[0]?.session ?? null,

      votes,

      count: votes.length,
      checked: rollCalls.length,

      failedChecks: failedRollCalls.length,
      failedRollCalls,

      unmatchedRollCalls,

      partial,
      complete: false,

      indexCoverage: {
        latestRollCall:
          indexData.latestRollCall,

        oldestRollCall:
          indexData.oldestDiscoveredRollCall,

        totalDiscovered:
          indexData.totalDiscovered,

        missingRollCallCount:
          indexData.missingRollCallCount,

        continuousSequence:
          indexData.continuousSequence
      },

      pagination: {
  mode: cursorProvided
    ? 'cursor'
    : 'offset',

  offset: cursorProvided
    ? null
    : offset,

  beforeRollCall,

  pageSize,

  nextOffset,
  nextBeforeRollCall,
  retryBeforeRollCall,

  hasMore:
    partial ||
    Boolean(indexData.pagination?.hasMore),

  retryRequired: partial
},

      source:
        'Clerk of the U.S. House of Representatives',

      sourceUrl: indexData.sourceUrl,

      retrievedAt:
        new Date().toISOString(),

      durationMs:
        Date.now() - startedAt,

      note: partial
        ? 'Some voting records could not be retrieved. ' +
          'Retry this page before continuing.'
        : 'Voting records retrieved from official House ' +
          'Clerk XML files. This page is not a complete ' +
          'voting history or voting score. An unmatched ' +
          'record does not establish nonparticipation.'

    }, votes.length === 0 && partial ? 502 : 200);

  } catch (error) {
    return json({
      success: false,

      error: controller.signal.aborted
        ? 'Combined voting history lookup timed out.'
        : 'Unable to retrieve voting history.',

      detail: error?.message || null,

      durationMs:
        Date.now() - startedAt

    }, 502);

  } finally {
    clearTimeout(timer);
  }
};
