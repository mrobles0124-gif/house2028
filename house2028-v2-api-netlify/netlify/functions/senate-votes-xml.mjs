
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control':
        status === 200 && body.found === true
          ? 'public, max-age=0, s-maxage=300'
          : 'no-store'
    }
  });

// Decode XML text without interpreting it as HTML.
const decodeXml = (value) => {
  if (value == null) return null;

  return value.replace(
    /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi,
    (match, entity) => {
      const named = {
        amp: '&',
        lt: '<',
        gt: '>',
        quot: '"',
        apos: "'"
      };

      if (entity.startsWith('#')) {
        const hex = entity[1]?.toLowerCase() === 'x';

        const number = parseInt(
          entity.slice(hex ? 2 : 1),
          hex ? 16 : 10
        );

        if (
          Number.isInteger(number) &&
          number > 0 &&
          number <= 0x10FFFF &&
          !(number >= 0xD800 && number <= 0xDFFF)
        ) {
          return String.fromCodePoint(number);
        }

        return match;
      }

      return named[entity.toLowerCase()] ?? match;
    }
  ).trim();
};

// Extract an individual XML element.
const readTag = (xml, tag) => {
  const match = xml.match(
    new RegExp(
      `<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}\\s*>`,
      'i'
    )
  );

  if (!match) return null;

  const value = match[1].trim();

  return value || null;
};

// Extract and decode a text field.
const readText = (xml, tag) => {
  const value = readTag(xml, tag);

  return value === null
    ? null
    : decodeXml(value);
};

// Convert a numeric XML field safely.
const readNumber = (xml, tag) => {
  const value = readText(xml, tag);

  if (value === null || !/^\d+$/.test(value)) {
    return null;
  }

  const number = Number(value);

  return Number.isSafeInteger(number)
    ? number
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

  const lisId = (
    url.searchParams.get('lisId') || ''
  ).trim().toUpperCase();

  const year = Number(
    url.searchParams.get('year') ||
    new Date().getFullYear()
  );

  const rollCall = Number(
    url.searchParams.get('rollCall') || 0
  );

  // Validate Senate LIS identifier.
  if (!/^S\d{3}$/.test(lisId)) {
    return json({
      error: 'Invalid Senate LIS identifier.'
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

  // Validate roll-call number.
  if (
    !Number.isSafeInteger(rollCall) ||
    rollCall < 1 ||
    rollCall > 99999
  ) {
    return json({
      error: 'Invalid Senate roll-call number.'
    }, 400);
  }

  // Calculate congressional session.
  const congress =
    Math.floor((year - 1789) / 2) + 1;

  const session =
    year % 2 === 1 ? 1 : 2;

  const paddedRollCall =
    String(rollCall).padStart(5, '0');

  // Construct official Senate XML URL.
  const sourceUrl =
    'https://www.senate.gov/legislative/LIS/' +
    `roll_call_votes/vote${congress}${session}/` +
    `vote_${congress}_${session}_${paddedRollCall}.xml`;

  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    8000
  );

  try {
    // Retrieve official voting record.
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

    // Validate expected XML structure.
    if (
      !/<roll_call_vote\b[^>]*>/i.test(xml) ||
      !/<\/roll_call_vote\s*>/i.test(xml)
    ) {
      throw new Error(
        'Unexpected Senate voting record format.'
      );
    }

    // Verify record identity.
    const sourceCongress =
      readNumber(xml, 'congress');

    const sourceSession = parseInt(
      readText(xml, 'session'),
      10
    );

    const sourceRollCall =
      readNumber(xml, 'vote_number');

    if (
      sourceCongress !== congress ||
      sourceSession !== session ||
      sourceRollCall !== rollCall
    ) {
      throw new Error(
        'Senate voting record identity mismatch.'
      );
    }

    // Extract official vote metadata.
    const officialDate =
      readText(xml, 'vote_date');

    const question =
      readText(xml, 'vote_question_text');

    const title =
      readText(xml, 'vote_title');

    const result =
      readText(xml, 'vote_result');

    const majorityRequired =
      readText(xml, 'majority_requirement');

    if (!officialDate || !question || !result) {
      throw new Error(
        'Required Senate vote metadata is missing.'
      );
    }

    // Extract legislation information.
    const document =
      readTag(xml, 'document') || '';

    const legislationType =
      readText(document, 'document_type');

    const legislationNumber =
      readText(document, 'document_number');

    const legislationName =
      readText(document, 'document_name');

    const legislationTitle =
      readText(document, 'document_title');

    const legislationCongress =
      readNumber(document, 'document_congress');

    // Extract amendment information when available.
    const amendment =
      readTag(xml, 'amendment') || '';

    const amendmentNumber =
      readText(amendment, 'amendment_number');

    const amendmentPurpose =
      readText(amendment, 'amendment_purpose');

    // Extract nomination information when available.
    const nomination =
      readTag(xml, 'nomination') || '';

    const nominationNumber =
      readText(nomination, 'nomination_number');

    const nominationName =
      readText(nomination, 'name');

    // Extract official Senate-wide vote totals.
    const count =
      readTag(xml, 'count');

    if (!count) {
      throw new Error(
        'Senate vote totals are missing.'
      );
    }

    const totals = {
      yeas: readNumber(count, 'yeas'),
      nays: readNumber(count, 'nays'),
      present: readNumber(count, 'present'),
      notVoting: readNumber(count, 'absent')
    };

    // Locate the official member voting records.
    const membersXml =
      readTag(xml, 'members');

    if (!membersXml) {
      throw new Error(
        'Senate member voting records are missing.'
      );
    }

    const members = [
      ...membersXml.matchAll(
        /<member\b[^>]*>([\s\S]*?)<\/member\s*>/gi
      )
    ];

    if (members.length === 0) {
      throw new Error(
        'No Senate member records were found.'
      );
    }

    // Match using the unique LIS identifier.
    const matchingMembers = members.filter(
      match =>
        readText(
          match[1],
          'lis_member_id'
        )?.toUpperCase() === lisId
    );

    if (matchingMembers.length > 1) {
      throw new Error(
        'Duplicate Senate LIS identifiers found.'
      );
    }

    // A missing identifier is not proof of absence.
    if (matchingMembers.length === 0) {
      const hasIdentifiers = members.some(
        match =>
          /^S\d{3}$/i.test(
            readText(match[1], 'lis_member_id') || ''
          )
      );

      if (!hasIdentifiers) {
        throw new Error(
          'Senate LIS identifiers are unavailable in this record.'
        );
      }

      return json({
        success: true,
        found: false,

        chamber: 'Senate',

        lisId,
        year,
        congress,
        session,
        rollCallNumber: rollCall,

        reason:
          'No matching LIS identifier was found in this vote.',

        source:
          'United States Senate Legislative Information System',

        sourceUrl,

        retrievedAt:
          new Date().toISOString(),

        durationMs:
          Date.now() - startedAt,

        note:
          'An unmatched record does not establish ' +
          'absence or nonparticipation.'
      });
    }

    const memberXml =
      matchingMembers[0][1];

    const position =
      readText(memberXml, 'vote_cast');

    if (!position) {
      throw new Error(
        'Matched Senate member has no recorded vote position.'
      );
    }

    // Extract calendar date without timezone conversion.
    let normalizedDate = null;

    const dateMatch = officialDate.match(
      /^([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})/
    );

    if (dateMatch) {
      const months = [
        'january', 'february', 'march',
        'april', 'may', 'june',
        'july', 'august', 'september',
        'october', 'november', 'december'
      ];

      const month = months.indexOf(
        dateMatch[1].toLowerCase()
      ) + 1;

      const day = Number(dateMatch[2]);
      const dateYear = Number(dateMatch[3]);

      const parsed = new Date(
        Date.UTC(dateYear, month - 1, day)
      );

      if (
        month > 0 &&
        parsed.getUTCFullYear() === dateYear &&
        parsed.getUTCMonth() === month - 1 &&
        parsed.getUTCDate() === day
      ) {
        normalizedDate =
          parsed.toISOString().slice(0, 10);
      }
    }

    // Return normalized voting record.
    return json({
      success: true,
      found: true,

      chamber: 'Senate',

      lisId,
      year,

      member: {
        lisId,

        firstName:
          readText(memberXml, 'first_name'),

        lastName:
          readText(memberXml, 'last_name'),

        state:
          readText(memberXml, 'state'),

        party:
          readText(memberXml, 'party')
      },

      vote: {
        congress,
        session,
        year,

        rollCallNumber: rollCall,

        date: normalizedDate,
        officialDate,

        position,

        title:
          legislationTitle || title,

        voteTitle: title,

        question,
        result,

        majorityRequired,

        legislation: legislationName,
        legislationType,
        legislationNumber,
        legislationCongress,

        amendmentNumber,
        amendmentPurpose,

        nominationNumber,
        nominationName,

        totals
      },

      source:
        'United States Senate Legislative Information System',

      sourceUrl,

      retrievedAt:
        new Date().toISOString(),

      durationMs:
        Date.now() - startedAt,

      note:
        'Individual voting record retrieved from ' +
        'official Senate XML. The recorded position ' +
        'applies to the specific voting question, ' +
        'not necessarily final passage of legislation.'

    });

  } catch (error) {
    return json({
      success: false,

      error: controller.signal.aborted
        ? 'Senate voting record lookup timed out.'
        : 'Unable to retrieve Senate voting record.',

      detail: error?.message || null,

      sourceUrl,

      durationMs:
        Date.now() - startedAt

    }, 502);

  } finally {
    clearTimeout(timer);
  }
};
