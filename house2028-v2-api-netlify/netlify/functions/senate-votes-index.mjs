
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': status === 200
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

  const year = Number(
    url.searchParams.get('year') ||
    new Date().getFullYear()
  );

  const offset = Number(
    url.searchParams.get('offset') || 0
  );

  const hasOffset =
    url.searchParams.has('offset');

  const hasCursor =
    url.searchParams.has('beforeRollCall');

  const beforeRollCall = hasCursor
    ? Number(url.searchParams.get('beforeRollCall'))
    : null;

  const pageSize = 8;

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

  // Do not mix pagination methods.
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

  // Convert year into congressional session.
  const congress = Math.floor(
    (year - 1789) / 2
  ) + 1;

  const session = year % 2 === 1
    ? 1
    : 2;

  const sourceUrl =
    'https://www.senate.gov/legislative/LIS/' +
    `roll_call_lists/vote_menu_${congress}_${session}.xml`;

  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    8000
  );

  try {
    // Retrieve official Senate voting index.
    const response = await fetch(sourceUrl, {
      signal: controller.signal,
      headers: {
        Accept: 'application/xml, text/xml'
      }
    });

    if (!response.ok) {
      throw new Error(
        `Senate source returned HTTP ${response.status}.`
      );
    }

    const xml = await response.text();

    // Read simple XML metadata fields.
    const readTag = (tag) => {
      const match = xml.match(
        new RegExp(
          `<${tag}\\b[^>]*>\\s*([^<]+?)\\s*</${tag}>`,
          'i'
        )
      );

      return match
        ? match[1].trim()
        : null;
    };

    // Validate the expected XML structure.
    if (
      !/<vote_summary\b[^>]*>/i.test(xml) ||
      !/<\/vote_summary\s*>/i.test(xml)
    ) {
      throw new Error(
        'Unexpected Senate voting index format.'
      );
    }

    // Verify the source belongs to the requested session.
    const sourceCongress = Number(
      readTag('congress')
    );

    const sourceSession = parseInt(
      readTag('session'),
      10
    );

    if (
      sourceCongress !== congress ||
      sourceSession !== session
    ) {
      throw new Error(
        'Senate voting index identity mismatch.'
      );
    }

    const sourceYear = readTag('congress_year');

    if (
      sourceYear !== null &&
      Number(sourceYear) !== year
    ) {
      throw new Error(
        'Senate voting index year mismatch.'
      );
    }

    // Extract discovered roll-call numbers.
    const rollCalls = new Set();

    const matches = xml.matchAll(
      /<vote_number>\s*(\d+)\s*<\/vote_number>/gi
    );

    for (const match of matches) {
      const number = Number(match[1]);

      if (
        Number.isSafeInteger(number) &&
        number > 0 &&
        number <= 100000
      ) {
        rollCalls.add(number);
      }
    }

    // Deduplicate and sort descending.
    const sortedRollCalls = [...rollCalls]
      .sort((a, b) => b - a);

    if (sortedRollCalls.length === 0) {
      throw new Error(
        'No roll-call numbers were found in the Senate index.'
      );
    }

    // Identify gaps in discovered numbering.
    const missingRollCalls = [];

    for (
      let i = 1;
      i <= sortedRollCalls[0];
      i++
    ) {
      if (!rollCalls.has(i)) {
        missingRollCalls.push(i);
      }
    }

    // Apply cursor or offset pagination.
    const eligibleRollCalls = hasCursor
      ? sortedRollCalls.filter(
          number => number < beforeRollCall
        )
      : sortedRollCalls.slice(offset);

    const selectedRollCalls =
      eligibleRollCalls.slice(0, pageSize);

    const hasMore =
      eligibleRollCalls.length > pageSize;

    const nextBeforeRollCall =
      hasMore && selectedRollCalls.length > 0
        ? selectedRollCalls[
            selectedRollCalls.length - 1
          ]
        : null;

    return json({
      success: true,

      chamber: 'Senate',

      year,
      congress,
      session,

      latestRollCall:
        sortedRollCalls[0],

      oldestDiscoveredRollCall:
        sortedRollCalls[
          sortedRollCalls.length - 1
        ],

      totalDiscovered:
        sortedRollCalls.length,

      missingRollCalls,

      missingRollCallCount:
        missingRollCalls.length,

      continuousSequence:
        missingRollCalls.length === 0,

      rollCalls: selectedRollCalls,

      count: selectedRollCalls.length,

      pagination: {
        mode: hasCursor
          ? 'cursor'
          : 'offset',

        offset: hasCursor
          ? null
          : offset,

        beforeRollCall,

        pageSize,

        nextOffset:
          !hasCursor && hasMore
            ? offset + pageSize
            : null,

        nextBeforeRollCall,

        hasMore
      },

      source:
        'United States Senate Legislative Information System',

      sourceUrl,

      retrievedAt:
        new Date().toISOString(),

      durationMs:
        Date.now() - startedAt,

      note:
        'Roll-call numbers discovered in the official ' +
        'Senate voting index. A continuous numbering ' +
        'sequence does not independently prove complete ' +
        'voting-record coverage.'

    });

  } catch (error) {
    return json({
      success: false,

      error: controller.signal.aborted
        ? 'Senate voting index lookup timed out.'
        : 'Unable to retrieve the Senate voting index.',

      detail: error?.message || null,

      sourceUrl,

      durationMs:
        Date.now() - startedAt

    }, 502);

  } finally {
    clearTimeout(timer);
  }
};
