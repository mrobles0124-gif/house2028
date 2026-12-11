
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

  if (
    !Number.isInteger(year) ||
    year < 1990 ||
    year > new Date().getFullYear()
  ) {
    return json({
      error: 'Invalid voting year.'
    }, 400);
  }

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

// Prevent ambiguous pagination requests.
if (
  cursorProvided &&
  url.searchParams.has('offset')
) {
  return json({
    error: 'Use either offset or beforeRollCall, not both.'
  }, 400);
}
  const sourceUrl =
    `https://clerk.house.gov/evslegacy/${year}/index.asp`;

  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    8000
  );

  try {
    const fetchPage = async (pageUrl) => {
      const response = await fetch(pageUrl, {
        signal: controller.signal,
        headers: {
          Accept: 'text/html'
        }
      });

      if (!response.ok) {
        throw new Error(
          `House Clerk returned HTTP ${response.status} for ${pageUrl}.`
        );
      }

      return response.text();
    };

    const rollCalls = new Set();
    const archivePages = new Set();
    const visitedPages = new Set();

    const addRollCall = (value) => {
      const number = Number(value);

      if (
        Number.isSafeInteger(number) &&
        number > 0
      ) {
        rollCalls.add(number);
      }
    };

    const extractLinks = (html, baseUrl) => {
      // Support quoted and unquoted HTML links.
      const links = html.matchAll(
        /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`=]+))/gi
      );

      for (const match of links) {
        const rawLink = (
          match[1] ||
          match[2] ||
          match[3] ||
          ''
        ).replace(/&amp;|&#38;|&#x26;/gi, '&');

        let link;

        try {
          link = new URL(rawLink, baseUrl);
        } catch {
          continue;
        }

        if (
  link.hostname !== 'clerk.house.gov' ||
  !['http:', 'https:'].includes(link.protocol)
) {
  continue;
}

// Normalize official legacy links to HTTPS.
link.protocol = 'https:';

// Normalize legacy archive paths.
if (
  link.pathname.startsWith(`/evs/${year}/`) &&
  /\/roll_\d+\.(?:asp|html?)$/i.test(link.pathname)
) {
  link.pathname = link.pathname.replace(
    '/evs/',
    '/evslegacy/'
  );
}

        // Recognize vote.asp?rollnumber=354&year=2026
        if (/\/vote\.asp$/i.test(link.pathname)) {
          const params = new Map(
            [...link.searchParams].map(
              ([key, value]) => [
                key.toLowerCase(),
                value
              ]
            )
          );

          const rollNumber = params.get('rollnumber');
          const voteYear = params.get('year');

          if (
            rollNumber &&
            (
              Number(voteYear) === year ||
              (
                !voteYear &&
                new RegExp(
                  `^/evs(?:legacy)?/${year}/`,
                  'i'
                ).test(link.pathname)
              )
            )
          ) {
            addRollCall(rollNumber);
          }

          continue;
        }

        // Accept both official directory formats.
        const validDirectory = new RegExp(
          `^/evs(?:legacy)?/${year}/`,
          'i'
        );

        if (!validDirectory.test(link.pathname)) {
          continue;
        }

        // Recognize direct XML or HTML vote links.
        const rollMatch = link.pathname.match(
          /\/roll(\d+)\.(?:xml|html?|asp)$/i
        );

        if (rollMatch) {
          addRollCall(rollMatch[1]);
          continue;
        }

        // Recognize annual archive pages.
        if (
          /\/roll_\d+\.(?:asp|html?)$/i
            .test(link.pathname)
        ) {
          link.hash = '';
          link.search = '';

          archivePages.add(link.href);
        }
      }
    };

    // Retrieve the main annual index.
    const indexHtml = await fetchPage(sourceUrl);

    visitedPages.add(sourceUrl);

    extractLinks(indexHtml, sourceUrl);

    const indexRollCalls = rollCalls.size;

    // Follow archive links, including newly discovered pages.
    while (true) {
      const pending = [...archivePages].filter(
        pageUrl => !visitedPages.has(pageUrl)
      );

      if (pending.length === 0) {
        break;
      }

      // Prevent unexpectedly large crawling operations.
      if (
        visitedPages.size + pending.length > 50
      ) {
        throw new Error(
          'House voting archive page limit exceeded.'
        );
      }

      const batch = pending.slice(0, 4);

      for (const pageUrl of batch) {
        visitedPages.add(pageUrl);
      }

      const pages = await Promise.all(
        batch.map(async (pageUrl) => ({
          pageUrl,
          html: await fetchPage(pageUrl)
        }))
      );

      for (const page of pages) {
        extractLinks(page.html, page.pageUrl);
      }
    }

    // Deduplicate and sort before pagination.
    const sortedRollCalls = [...rollCalls]
      .sort((a, b) => b - a);

    if (sortedRollCalls.length === 0) {
      throw new Error(
        'No roll-call links were found in the index.'
      );
    }

    // Identify gaps in the discovered numbering.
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

    // Select records using cursor or offset pagination.
const eligibleRollCalls = cursorProvided
  ? sortedRollCalls.filter(
      number => number < beforeRollCall
    )
  : sortedRollCalls;

const startIndex = cursorProvided
  ? 0
  : offset;

const selectedRollCalls = eligibleRollCalls.slice(
  startIndex,
  startIndex + pageSize
);

const hasMore =
  startIndex + pageSize < eligibleRollCalls.length;

// Advance using the oldest examined roll call.
const nextBeforeRollCall =
  hasMore && selectedRollCalls.length > 0
    ? selectedRollCalls[selectedRollCalls.length - 1]
    : null;

    return json({
      success: true,
      year,

      latestRollCall: sortedRollCalls[0],

      oldestDiscoveredRollCall:
        sortedRollCalls[sortedRollCalls.length - 1],

      totalDiscovered: sortedRollCalls.length,

      indexRollCalls,

      archivePagesChecked:
        visitedPages.size - 1,

      missingRollCalls,

      missingRollCallCount:
        missingRollCalls.length,

      continuousSequence:
        missingRollCalls.length === 0,

      rollCalls: selectedRollCalls,

      count: selectedRollCalls.length,

      pagination: {
  mode: cursorProvided
    ? 'cursor'
    : 'offset',

  offset: cursorProvided
    ? null
    : offset,

  beforeRollCall,

  pageSize,

  nextOffset: !cursorProvided && hasMore
    ? offset + pageSize
    : null,

  nextBeforeRollCall,

  hasMore
},

      source: 'Clerk of the U.S. House of Representatives',

      sourceUrl,

      retrievedAt: new Date().toISOString(),

      durationMs: Date.now() - startedAt,

      note:
        'Roll-call numbers discovered in the official ' +
        'index and recognized archive pages. A continuous ' +
        'numbering sequence does not independently prove ' +
        'complete voting-record coverage.'
    });

  } catch (error) {
    return json({
      success: false,

      error: controller.signal.aborted
        ? 'House voting index lookup timed out.'
        : 'Unable to retrieve the House voting index.',

      detail: error?.message || null,

      durationMs: Date.now() - startedAt
    }, 502);

  } finally {
    clearTimeout(timer);
  }
};
