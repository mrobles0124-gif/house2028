
const DATA_URL =
  'https://raw.githubusercontent.com/' +
  'unitedstates/congress-legislators/main/' +
  'legislators-current.json';

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type':
        'application/json; charset=utf-8',

      'Cache-Control':
        status === 200 && body.found === true
          ? 'public, max-age=0, s-maxage=3600'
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

  // Validate the congressional identifier.
  if (!/^[A-Z][0-9]{6}$/.test(bioguideId)) {
    return json({
      error: 'Invalid congressional BioGuide ID.'
    }, 400);
  }

  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    8000
  );

  try {
    // Retrieve the congressional ID crosswalk.
    const response = await fetch(DATA_URL, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json'
      }
    });

    if (!response.ok) {
      throw new Error(
        `Identifier source returned HTTP ${response.status}.`
      );
    }

    const legislators = await response.json();

    if (!Array.isArray(legislators)) {
      throw new Error(
        'Invalid congressional identifier dataset.'
      );
    }

    // Match by exact BioGuide ID, never by name.
    const matches = legislators.filter(
      member => member.id?.bioguide === bioguideId
    );

    if (matches.length > 1) {
      throw new Error(
        'Duplicate congressional identifiers found.'
      );
    }

    const member = matches[0];

    if (!member) {
      return json({
        success: true,
        found: false,
        bioguideId,
        reason: 'Member not found in current dataset.',
        sourceUrl: DATA_URL
      });
    }

    const terms = Array.isArray(member.terms)
      ? member.terms
      : [];

    const senateTerms = terms.filter(
      term => term.type === 'sen'
    );

    const lisId = String(
      member.id?.lis || ''
    ).trim().toUpperCase();

    // Confirm that this member has Senate service.
    if (
      senateTerms.length === 0 ||
      !/^S[0-9]{3}$/.test(lisId)
    ) {
      return json({
        success: true,
        found: false,
        bioguideId,

        reason:
          'No valid Senate LIS identifier found.',

        sourceUrl: DATA_URL
      });
    }

    // Return the verified identifier mapping.
    return json({
      success: true,
      found: true,

      bioguideId,
      lisId,

      member: {
        firstName: member.name?.first || null,
        lastName: member.name?.last || null,

        officialName:
          member.name?.official_full || null,

        senateTerms: senateTerms.map(term => ({
          start: term.start,
          end: term.end,
          state: term.state,
          party: term.party
        }))
      },

      source:
        'United States Congress Legislators dataset',

      sourceType:
        'Community-maintained identifier crosswalk',

      sourceUrl: DATA_URL,

      retrievedAt: new Date().toISOString(),

      durationMs: Date.now() - startedAt

    });

  } catch (error) {
    return json({
      success: false,

      error: controller.signal.aborted
        ? 'Senate identifier lookup timed out.'
        : 'Unable to retrieve Senate identifier.',

      detail: error?.message || null,

      durationMs: Date.now() - startedAt

    }, 502);

  } finally {
    clearTimeout(timer);
  }
};
