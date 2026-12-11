
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });

// Decode common XML entities.
const decodeXML = (value = '') =>
  value.replace(
    /&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);/gi,
    (match, entity) => {
      const entities = {
        amp: '&',
        lt: '<',
        gt: '>',
        quot: '"',
        apos: "'"
      };

      if (entity.startsWith('#')) {
        const hex = entity[1].toLowerCase() === 'x';
        const number = parseInt(
          entity.slice(hex ? 2 : 1),
          hex ? 16 : 10
        );

        return number > 0 && number <= 0x10FFFF
          ? String.fromCodePoint(number)
          : match;
      }

      return entities[entity] ?? match;
    }
  );

// Extract the contents of a known XML tag.
const getTag = (xml, tag) => {
  const pattern = new RegExp(
    `<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`,
    'i'
  );

  const match = xml.match(pattern);

  return match
    ? decodeXML(match[1].trim())
    : null;
};

// Extract an attribute from an XML element.
const getAttribute = (element, attribute) => {
  const pattern = new RegExp(
    `\\s${attribute}\\s*=\\s*(["'])(.*?)\\1`,
    'i'
  );

  const match = element.match(pattern);

  return match
    ? decodeXML(match[2])
    : null;
};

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

  const rollCall = Number(
    url.searchParams.get('rollCall') || 286
  );

  // Validate request parameters.
  if (!/^[A-Z][0-9]{6}$/.test(bioguideId)) {
    return json({
      error: 'Invalid congressional BioGuide ID.'
    }, 400);
  }

  if (
    !Number.isInteger(year) ||
    year < 1990 ||
    year > new Date().getUTCFullYear()
  ) {
    return json({
      error: 'Invalid voting year.'
    }, 400);
  }

  if (
    !Number.isInteger(rollCall) ||
    rollCall < 1 ||
    rollCall > 9999
  ) {
    return json({
      error: 'Invalid roll-call number.'
    }, 400);
  }

  // Construct the official House Clerk XML URL.
  const paddedRollCall = String(rollCall)
    .padStart(3, '0');

  const sourceUrl =
    `https://clerk.house.gov/evs/${year}/` +
    `roll${paddedRollCall}.xml`;

  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    8000
  );

  try {
    // Retrieve the original government XML.
    const response = await fetch(sourceUrl, {
      signal: controller.signal,
      headers: {
        Accept: 'application/xml, text/xml'
      }
    });

    if (!response.ok) {
      return json({
        error: 'Unable to retrieve official roll call.',
        upstreamStatus: response.status,
        sourceUrl
      }, response.status === 404 ? 404 : 502);
    }

    const xml = await response.text();

    // Verify that the response contains voting data.
    const metadata = xml.match(
      /<vote-metadata\b[^>]*>([\s\S]*?)<\/vote-metadata>/i
    );

    if (!metadata) {
      return json({
        error: 'Unexpected XML response structure.',
        sourceUrl
      }, 502);
    }

    const voteMetadata = metadata[1];

    const actualRollCall = Number(
      getTag(voteMetadata, 'rollcall-num')
    );

    if (actualRollCall !== rollCall) {
      return json({
        error: 'Roll-call identity mismatch.',
        sourceUrl
      }, 502);
    }

    // Extract each individual recorded-vote block.
    const recordedVotes = [
      ...xml.matchAll(
        /<recorded-vote\b[^>]*>([\s\S]*?)<\/recorded-vote>/gi
      )
    ];

    if (!recordedVotes.length) {
      return json({
        error: 'No individual voting records found.',
        sourceUrl
      }, 502);
    }

    let selectedMember = null;

    // Find the exact BioGuide ID.
    for (const record of recordedVotes) {
      const block = record[1];

      const legislator = block.match(
        /<legislator\b([^>]*)>([\s\S]*?)<\/legislator>/i
      );

      if (!legislator) continue;

      const attributes = legislator[1];

      const memberId = getAttribute(
        attributes,
        'name-id'
      );

      if (
        memberId?.toUpperCase() !== bioguideId
      ) {
        continue;
      }

      if (selectedMember) {
        return json({
          error: 'Duplicate member identity found.',
          bioguideId,
          sourceUrl
        }, 502);
      }

      selectedMember = {
        bioguideId: memberId,
        name: decodeXML(legislator[2].trim()),
        state: getAttribute(attributes, 'state'),
        party: getAttribute(attributes, 'party'),
        position: getTag(block, 'vote')
      };
    }

    if (!selectedMember) {
      return json({
        success: true,
        found: false,
        bioguideId,
        year,
        rollCallNumber: rollCall,
        sourceUrl,
        note:
          'No matching member record was found. ' +
          'This does not establish absence or nonparticipation.',
        durationMs: Date.now() - startedAt
      });
    }

    if (!selectedMember.position) {
      return json({
        error: 'Member found without a voting position.',
        bioguideId,
        sourceUrl
      }, 502);
    }

    // Return structured JSON for CivicAtlas.
    return json({
      success: true,
      found: true,
      member: selectedMember,

      vote: {
        congress: Number(
          getTag(voteMetadata, 'congress')
        ) || null,

        session: getTag(
          voteMetadata,
          'session'
        ),

        year,
        rollCallNumber: rollCall,

        date: getTag(
          voteMetadata,
          'action-date'
        ),

        legislation: getTag(
          voteMetadata,
          'legis-num'
        ),

        title: getTag(
          voteMetadata,
          'vote-desc'
        ),

        question: getTag(
          voteMetadata,
          'vote-question'
        ),

        voteType: getTag(
          voteMetadata,
          'vote-type'
        ),

        result: getTag(
          voteMetadata,
          'vote-result'
        ),

        position: selectedMember.position
      },

      totalRecordedVotes: recordedVotes.length,

      source: 'Clerk of the U.S. House of Representatives',
      sourceUrl,
      retrievedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt
    });

  } catch (error) {
    return json({
      error: controller.signal.aborted
        ? 'House Clerk XML request timed out.'
        : 'Unable to process House Clerk voting data.',
      sourceUrl,
      durationMs: Date.now() - startedAt
    }, 502);

  } finally {
    clearTimeout(timer);
  }
};
