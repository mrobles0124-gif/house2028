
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
    url.searchParams.get('year') ??
    new Date().getFullYear()
  );

  const hasOffset = url.searchParams.has('offset');

  const hasCursor =
    url.searchParams.has('beforeRollCall');

  const offset = Number(
    url.searchParams.get('offset') ?? 0
  );

  const beforeRollCall = hasCursor
    ? Number(url.searchParams.get('beforeRollCall'))
    : null;

  const pageSize = 8;
  const maxConcurrentChecks = 4;

  // Validate congressional BioGuide ID.
  if (!/^[A-Z][0-9]{6}$/.test(bioguideId)) {
    return json({
      error: 'Invalid congressional BioGuide ID.'
    }, 400);
  }

  // Validate voting year.
  if (
    !Number.isInteger(year) ||
    year < 1989 ||
    year > new Date().getFullYear()
  ) {
    return json({
      error: 'Invalid voting year.'
    }, 400);
  }

  // Do not allow both pagination methods.
  if (hasOffset && hasCursor) {
    return json({
      error:
        'Use either offset or beforeRollCall, not both.'
    }, 400);
  }

  // Validate offset pagination.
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

  // Validate cursor pagination.
  if (
    hasCursor &&
    (
      !Number.isSafeInteger(beforeRollCall) ||
      beforeRollCall < 1
    )
  ) {
    return json({
      error: 'Invalid beforeRollCall cursor.'
    }, 400);
  }

  const congress =
    Math.floor((year - 1789) / 2) + 1;

  const session = year % 2 === 1 ? 1 : 2;

  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    20000
  );

  // Reuse existing Netlify functions.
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
    // STEP 1:
    // Convert BioGuide ID into Senate LIS ID.

    const identityData = await getFunctionData(
      'senate-member-id',
      {
        bioguideId
      }
    );

    if (identityData.found === false) {
      return json({
        success: false,
        found: false,
        chamber: 'Senate',
        bioguideId,
        error:
          'No Senate LIS identifier was found.',
        reason: identityData.reason || null,
        sourceUrl: identityData.sourceUrl || null
      }, 404);
    }

    if (
      identityData.found !== true ||
      identityData.bioguideId !== bioguideId ||
      !/^S[0-9]{3}$/.test(identityData.lisId || '')
    ) {
      throw new Error(
        'Invalid Senate identifier response.'
      );
    }

    const lisId = identityData.lisId;

    // STEP 2:
    // Retrieve the official Senate roll-call index.

    const indexParams = { year };

    if (hasCursor) {
      indexParams.beforeRollCall = beforeRollCall;
    } else {
      indexParams.offset = offset;
    }

    const indexData = await getFunctionData(
      'senate-votes-index',
      indexParams
    );

    if (
      indexData.chamber !== 'Senate' ||
      Number(indexData.year) !== year ||
      Number(indexData.congress) !== congress ||
      Number(indexData.session) !== session ||
      !Array.isArray(indexData.rollCalls) ||
      indexData.rollCalls.length > pageSize ||
      !indexData.pagination ||
      indexData.rollCalls.some(
        number =>
          !Number.isSafeInteger(number) ||
          number < 1 ||
          (hasCursor && number >= beforeRollCall)
      )
    ) {
      throw new Error(
        'Invalid Senate roll-call index response.'
      );
    }

    const rollCalls = [
      ...new Set(indexData.rollCalls)
    ].sort((a, b) => b - a);

    const indexPagination = indexData.pagination;

    if (
      typeof indexPagination.hasMore !== 'boolean' ||
      (
        indexPagination.hasMore &&
        (
          rollCalls.length === 0 ||
          indexPagination.nextBeforeRollCall !==
            rollCalls[rollCalls.length - 1]
        )
      )
    ) {
      throw new Error(
        'Invalid Senate index pagination response.'
      );
    }

    const votes = [];
    const failedRollCalls = [];
    const unmatchedRollCalls = [];

    // STEP 3:
    // Retrieve an individual senator's recorded vote.

    const checkVote = async (rollCall) => {
      try {
        const data = await getFunctionData(
          'senate-votes-xml',
          {
            lisId,
            year,
            rollCall
          }
        );

        if (
          data.chamber !== 'Senate' ||
          data.lisId !== lisId ||
          Number(data.year) !== year
        ) {
          throw new Error(
            'Senate voting record identity mismatch.'
          );
        }

        if (data.found === false) {
          if (
            Number(data.rollCallNumber) !== rollCall ||
            Number(data.congress) !== congress ||
            Number(data.session) !== session
          ) {
            throw new Error(
              'Unmatched Senate record identity mismatch.'
            );
          }

          return {
            status: 'not-found',
            rollCall
          };
        }

        if (
          data.found !== true ||
          !data.member ||
          !data.vote ||
          data.member.lisId !== lisId ||
          Number(data.vote.rollCallNumber) !== rollCall ||
          Number(data.vote.year) !== year ||
          Number(data.vote.congress) !== congress ||
          Number(data.vote.session) !== session ||
          typeof data.vote.position !== 'string' ||
          !data.vote.position.trim() ||
          typeof data.sourceUrl !== 'string'
        ) {
          throw new Error(
            'Invalid individual Senate voting record.'
          );
        }

        const record = data.vote;

        // Normalize legislation type for frontend use.
        const legislationType =
          String(record.legislationType || '')
            .replace(/[^A-Z]/gi, '')
            .toUpperCase() || null;

        const legislationNumber =
          record.legislationNumber != null
            ? String(record.legislationNumber)
            : null;

        return {
          status: 'found',

          vote: {
            chamber: 'Senate',

            congress,
            session,
            year,
            rollCallNumber: rollCall,

            date: record.date || null,
            officialDate: record.officialDate || null,

            position: record.position,

            title: record.title || null,
            voteTitle: record.voteTitle || null,
            question: record.question || null,
            result: record.result || null,

            majorityRequired:
              record.majorityRequired || null,

            legislation:
              record.legislation || null,

            legislationType,
            legislationNumber,

            legislationCongress:
              record.legislationCongress ?? null,

            amendmentNumber:
              record.amendmentNumber ?? null,

            amendmentPurpose:
              record.amendmentPurpose || null,

            nominationNumber:
              record.nominationNumber ?? null,

            nominationName:
              record.nominationName || null,

            totals: {
              yeas: record.totals?.yeas ?? null,
              nays: record.totals?.nays ?? null,
              present: record.totals?.present ?? null,
              notVoting: record.totals?.notVoting ?? null
            },

            sourceUrl: data.sourceUrl
          }
        };

      } catch (error) {
        return {
          status: 'failed',
          rollCall,
          error:
            error?.message || 'Unknown error'
        };
      }
    };

    // STEP 4:
    // Process four voting records concurrently.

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

    // STEP 5:
    // Guarantee descending chronological roll-call order.

    votes.sort(
      (a, b) =>
        b.rollCallNumber - a.rollCallNumber
    );

    const partial =
      failedRollCalls.length > 0;

    // Never advance past a page containing failed checks.

    const nextOffset = partial
      ? (hasCursor ? null : offset)
      : indexPagination.nextOffset ?? null;

    const nextBeforeRollCall = partial
      ? null
      : indexPagination.nextBeforeRollCall ?? null;

    // STEP 6:
    // Return the combined Senate voting history.

    return json({
      success: true,
      found: true,

      chamber: 'Senate',

      bioguideId,
      lisId,

      year,
      congress,
      session,

      member: identityData.member || null,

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
        mode: hasCursor ? 'cursor' : 'offset',

        offset: hasCursor ? null : offset,

        beforeRollCall,

        pageSize,

        nextOffset,
        nextBeforeRollCall,

        retryBeforeRollCall: partial
          ? beforeRollCall
          : null,

        hasMore:
          partial ||
          indexPagination.hasMore,

        retryRequired: partial
      },

      identifierSource: {
        source: identityData.source || null,
        sourceType: identityData.sourceType || null,
        sourceUrl: identityData.sourceUrl || null
      },

      source:
        'United States Senate Legislative Information System',

      sourceUrl: indexData.sourceUrl,

      retrievedAt:
        new Date().toISOString(),

      durationMs:
        Date.now() - startedAt,

      note: partial
        ? 'Some Senate voting records could not be ' +
          'retrieved. Retry this page before continuing.'
        : 'Voting records retrieved from official Senate ' +
          'XML files. This page is not a complete voting ' +
          'history or voting score. An unmatched record ' +
          'does not establish nonparticipation. A recorded ' +
          'position applies to the specific voting question, ' +
          'not necessarily final passage of legislation.'

    }, votes.length === 0 && partial ? 502 : 200);

  } catch (error) {
    return json({
      success: false,

      chamber: 'Senate',

      error: controller.signal.aborted
        ? 'Combined Senate voting history lookup timed out.'
        : 'Unable to retrieve Senate voting history.',

      detail: error?.message || null,

      durationMs:
        Date.now() - startedAt

    }, 502);

  } finally {
    clearTimeout(timer);
  }
};
