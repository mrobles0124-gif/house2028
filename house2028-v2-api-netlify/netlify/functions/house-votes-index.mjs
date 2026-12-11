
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

    const indexHtml = await fetchPage(sourceUrl);

    const rollCalls = new Set();
    const archivePages = new Set();

    const extractLinks = (html, baseUrl) => {
      const links = html.matchAll(
        /href\s*=\s*["']([^"']+)["']/gi
      );

      for (const match of links) {
        let link;

        try {
          link = new URL(match[1], baseUrl);
        } catch {
          continue;
        }

        if (
          link.origin !== 'https://clerk.house.gov' ||
          !link.pathname.startsWith(`/evs/${year}/`)
        ) {
          continue;
        }

        const rollMatch = link.pathname.match(
          /\/roll(\d+)\.xml$/i
        );

        if (rollMatch) {
          const number = Number(rollMatch[1]);

          if (
            Number.isSafeInteger(number) &&
            number > 0
          ) {
            rollCalls.add(number);
          }

          continue;
        }

        if (
          /\/(?:ROLL_\d+|roll\d+)\.(?:asp|html?)$/i
            .test(link.pathname)
        ) {
          archivePages.add(link.href);
        }
      }
    };

    extractLinks(indexHtml, sourceUrl);

    // Retrieve archive pages concurrently.
    const archives = [...archivePages];

    for (
      let i = 0;
      i < archives.length;
      i += 4
    ) {
      const batch = archives.slice(i, i + 4);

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

    const sortedRollCalls = [...rollCalls]
      .sort((a, b) => b - a);

    if (sortedRollCalls.length === 0) {
      throw new Error(
        'No roll-call links were found in the index.'
      );
    }

    const selectedRollCalls = sortedRollCalls.slice(
      offset,
      offset + pageSize
    );

    const hasMore =
      offset + pageSize < sortedRollCalls.length;

    return json({
      success: true,
      year,
      latestRollCall: sortedRollCalls[0],
      oldestDiscoveredRollCall:
        sortedRollCalls[sortedRollCalls.length - 1],
      totalDiscovered: sortedRollCalls.length,
      archivePagesChecked: archives.length,
      rollCalls: selectedRollCalls,
      count: selectedRollCalls.length,

      pagination: {
        offset,
        pageSize,
        nextOffset: hasMore
          ? offset + pageSize
          : null,
        hasMore
      },

      source: 'Clerk of the U.S. House of Representatives',
      sourceUrl,
      retrievedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,

      note:
        'Roll-call numbers discovered in the official ' +
        'index and recognized archive pages. ' +
        'Coverage must be validated before treating ' +
        'this as a complete annual index.'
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
