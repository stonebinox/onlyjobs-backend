export interface UnseenContent {
  kind: "link" | "attachment" | "media";
  reference: string;
}

// Any alphabetic TLD, except tech names that look like domains (Node.js, ASP.NET, Socket.io)
const DOMAIN =
  "(?!(?:asp|ado|vb)\\.net\\b|socket\\.io\\b)(?:[a-z0-9-]+\\.)+(?!js\\b)[a-z]{2,24}";

// http(s)://, www., or a bare domain followed by a path (covers shortened URLs)
const URL_PATTERN = new RegExp(
  `(?:https?://|\\bwww\\.|(?<![@\\w.-])${DOMAIN}/)[^\\s<>\\[\\]"]*`,
  "gi"
);

// Stands in for a removed URL, so "open <url>" can be told apart from "open to travel"
const URL_MARK = "§";

// Words that turn a content noun into a modifier: "site reliability", "video call"
const MODIFIES: Record<string, string> = {
  site: "reliability|metrics|visits?",
  product:
    "management|managers?|areas?|requirements?|roadmaps?|teams?|strategy|sense|thinking|design|leads?|owners?",
  report: "lines?|structures?|to",
  post: "mortems?",
  file: "systems?",
  page: "rank",
  video: "calls?|interviews?",
  image: "processing",
  demo: "days?",
  audio: "engineering|engineers?|processing|production|editing|equipment|systems?",
};
const PHYSICAL_SITE = "(?:client|job|work|office|construction|customer)";
// The single source of content nouns; every pattern builds from these
const MEDIA_NOUNS =
  "video|recording|podcast|episode|screenshot|image|audio clip|audio|clip|voice note|voice memo|voicemail|webinar|livestream|talk|interview recording";
const FILE_NOUNS =
  "doc|document|pdf|deck|slides|attachment|spreadsheet|file|brief|assignment|essay|handbook|case study|report|whitepaper|presentation|notebook";
const LINK_NOUNS =
  "link|site|website|page|article|blog post|blog|post|product|demo|homepage|portfolio piece|repo|repository";
const ALL_NOUNS = `${MEDIA_NOUNS}|${FILE_NOUNS}|${LINK_NOUNS}`;
// A noun running into one of these only modifies it: "audio pipeline", "talk track"
const NON_CONTENT_HEADS =
  "pipelines?|platforms?|infrastructure|systems?|tracks?|engineering|engineers?|processing|tools?|tooling|stacks?|software|quality|setups?|teams?|strategy|strategies";
const NOT_A_MODIFIER = `(?![- ](?:(?:${ALL_NOUNS})[- ])*(?:${NON_CONTENT_HEADS})\\b)`;
const guarded = (noun: string): string => {
  const before =
    noun === "site"
      ? `(?<!\\b${PHYSICAL_SITE}[- ])`
      : noun === "post"
        ? "(?<!\\bjob[- ])"
        : // "a talk" is something to give, not something to hear
          noun === "talk"
          ? "(?<=\\b(?:our|the|this)\\s+)"
          : "";
  const after = MODIFIES[noun] ? `(?![- ](?:${MODIFIES[noun]})\\b)` : "";
  return `${before}${noun}${after}${NOT_A_MODIFIER}`;
};
const alternatives = (nouns: string): string => nouns.split("|").map(guarded).join("|");
// Seen, heard or watched
const MEDIA_WORD = alternatives(MEDIA_NOUNS);
const NOUN_WORD = `(?:${alternatives(ALL_NOUNS)})`;
// The head of a noun phrase: in "product demo" it is "demo", not "product"
const NOUN = `${NOUN_WORD}(?![- ]${NOUN_WORD}(?![-\\w]))`;
// Further nouns completing a phrase begun by a fixed noun list: "the video page"
const NOUN_TAIL = `(?:[- ]${NOUN_WORD}(?![-\\w]))*`;
// The job posting is visible to the model
const JOB_POSTING =
  /\b(?:job[- ](?:post(?:ing)?|description|listing)|role description|this (?:role|position))\b/i;
// "site reliability" is not a site, though "site reliability blog" is still a blog
const COMPOUND = new RegExp(
  `\\b(?:${PHYSICAL_SITE}[- ]site|${Object.entries(MODIFIES)
    .map(([noun, next]) => `${noun}[- ](?:${next})`)
    .join("|")})\\b`,
  "gi"
);

// Words that cannot sit between a determiner and its noun
const BREAKS_PHRASE =
  "(?:to|through|from|with|without|on|in|at|of|for|about|into|over|by|and|or|then|but|if|is|are|us|me|you|here|source|pull)";
const ADJECTIVE = `(?:\\s+(?!${BREAKS_PHRASE}\\b)[\\w'’-]+)`;

// "open" and "check" are directives only when they act on content ("open to travel" is not)
const OPEN = `open(?=(?:\\s+(?:up|this|it|that))?\\s*:?\\s*${URL_MARK}|\\s+${DOMAIN}\\b|\\s+(?:the|our|this|that|these|those|a|an|my|your|each|attached)${ADJECTIVE}{0,3}?\\s+${NOUN}(?![-\\w])|(?:\\s+the)?\\s+(?:above|below|attached)\\b|\\s+(?:this|it)(?=\\s*(?:$|[.:(\\[\\]]|and\\b)))`;
const CHECK = `check(?=(?:\\s+(?:this|it))?\\s*:?\\s*${URL_MARK}|\\s+${DOMAIN}\\b|\\s+(?:this|it)\\s+out\\b|\\s+(?:our|the|this)${ADJECTIVE}{0,3}?\\s+${NOUN}(?![-\\w]))`;

// Directives that count without a URL; bare "see" is too common there (see SEE_NAMED)
const CONTENT_VERBS = `(?:visit|go to|read|review|skim|check out|look at|take a look(?: at)?|have a look at|${OPEN}|click|watch|listen(?: to)?|explore|browse|download|summari[sz]e)`;
// With a URL, "see" and "complete" are directives too
const VERBS = `(?:${CONTENT_VERBS}|see|${CHECK}|complete)`;
const OPINION =
  "(?:what you think|what (?:do|did) you think|your thoughts|your opinion|your take|react to|comment on|what you noticed|what did you learn|what resonated|takeaways?|impressions)";
const DIRECTIVE_OR_OPINION = new RegExp(`\\b(?:${VERBS}|${OPINION})\\b`, "i");

// "How do you review...", "Describe a time you had to read..." ask about habits, not content
const HYPOTHETICAL = new RegExp(
  `\\b(?:how (?:would|do|did) you|describe how|describe a time)(?:\\s+[\\w'’-]+){0,6}?\\s+${VERBS}(?:\\s+(?:and|or)\\s+${VERBS})*\\b`,
  "gi"
);

// A scheme or www. marks a real link; a bare domain may just be a company name (Booking.com)
const EXPLICIT_URL = /^(?:https?:\/\/|www\.)/i;
const OPINION_ASK = new RegExp(`\\b${OPINION}\\b`, "i");
const OPENS_DIRECTIVE = new RegExp(`^${VERBS}\\b`, "i");
// A domain with no path only counts when it is what the reader is sent to or asked about
const VISIT_DOMAIN = new RegExp(`^${VERBS}\\s+(${DOMAIN})\\b`, "i");
const OPINION_OF_DOMAIN = new RegExp(
  `\\b${OPINION}(?:\\s+(?:of|about|on))?\\s+(${DOMAIN})\\b`,
  "i"
);
const ATTACHMENT = new RegExp(
  `\\b(?:(?:the|this|our) )?attached (?:pdf|document|file|deck|brief)\\b${NOUN_TAIL}`,
  "i"
);
const MEDIA = new RegExp(
  `\\b(?:the|this|our) (?:${MEDIA_WORD})\\b${NOUN_TAIL} (?:above|below|linked|attached)\\b`,
  "i"
);
const SHOWN = `(the (?:${MEDIA_WORD}|${alternatives("attachment|document|file")})\\b${NOUN_TAIL})`;
const BASED_ON = new RegExp(`\\bbased on ${SHOWN}`, "i");
const LOOKING_AT = new RegExp(`\\blooking at ${SHOWN}`, "i");

const WORDS = "(?:\\s+[\\w'’-]+)";
// Directive verb, then within a few words (same sentence) a content noun or a pointer to it
const NAMED_CONTENT = new RegExp(
  `^${CONTENT_VERBS}(?=\\s)(${WORDS}{0,6}?\\s+(?:attached(?:\\s+${NOUN})?|${NOUN}(?:\\s+(?:above|below|attached|linked))?|(?:above|below)(?!\\s*\\$?\\d)))\\b`,
  "i"
);
const SEE_NAMED = new RegExp(
  `^see\\s+((?:the|this)\\s+(?:${MEDIA_WORD}|${alternatives("link|page|document|pdf|article|post|deck|attachment")})\\b${NOUN_TAIL})`,
  "i"
);
// Bare "check" needs a named item, so "check the box below" is left alone
const CHECK_NAMED = new RegExp(
  `^check\\s+((?:our|the|this)${WORDS}{0,3}?\\s+${NOUN})(?![-\\w])`,
  "i"
);
const DETERMINED_NOUN = `((?:our|the|this)${ADJECTIVE}{0,3}?\\s+${NOUN})(?![-\\w])`;
const OPINION_OF_NAMED = new RegExp(
  `\\b(?:what (?:do|did) you think (?:of|about)|your thoughts on)\\s+${DETERMINED_NOUN}`,
  "i"
);
const AFTER_CONSUMING = new RegExp(
  `\\b(?:after (?:reading|watching|listening to|reviewing)|having (?:read|watched|reviewed)|once you(?:['’]ve| have) (?:read|watched|listened to|reviewed))\\s+${DETERMINED_NOUN}`,
  "i"
);
// A further item joined to the first: "the case study and the homepage"
const ALSO_NAMED = new RegExp(
  `\\b(?:and|or|as well as|plus)\\s+(?:also\\s+)?${DETERMINED_NOUN}`,
  "gi"
);
const LISTEN_TO = new RegExp(`^listen to(${WORDS}{1,6}?)(?=\\s+and\\b|\\s*,|\\s*$)`, "i");
const SEE_ATTACHMENT = /\b(?:see (?:the )?attach(?:ed|ment)|please find attached)\b/i;

// . ! ? ; : end a sentence only before whitespace, so "Node.js" stays whole
const SENTENCE = /(?:[^.!?;:\n]|[.!?;:](?!\s|$))+/g;
// Politeness that may precede an imperative: "Please", "Can you", "Before answering,"
const leadIn = (wouldYou: string): RegExp =>
  new RegExp(
    `^[^a-z]*(?:(?:please|kindly|carefully|first|then|also|now|next|(?:can|could|will) you|${wouldYou}|take a (?:moment|few minutes) to|we(?:['’]d| would) like you to|we ask that you|we want you to|i(?:['’]d| would) like you to|you(?:['’]ll| will) need to|before (?:answering|applying|you answer))\\b,?\\s*)*`,
    "i"
  );
const LEAD_IN = leadIn("would you");
// A "Would you ...?" question is usually hypothetical, unless it says please
const QUESTION_LEAD_IN = leadIn("would you(?=\\s+(?:please|kindly)\\b)");
// "Would you watch the video, please?" is a request
const TRAILING_PLEASE = /\b(?:please|kindly)\s*$/i;
// "Having read the job description, visit ...": the instruction follows the comma
const PREREQUISITE =
  /^[^a-z]*(?:having|after|once|when you|before|based on|looking at)\b[^,]*,\s*/i;
// A later clause starts a second imperative only when the sentence itself opens with one
const OPENS_IMPERATIVE = new RegExp(
  `^(?:${VERBS}|sign up|log ?in|head(?: over)? to|pick|choose|find|try)\\b`,
  "i"
);
const CLAUSE_BREAK = /,|\band\b|\bthen\b/gi;
// Not "above 5 years" / "below $100"
const ABOVE = /\babove\b(?!\s*\$?\d)/i;
const BELOW = /\bbelow\b(?!\s*\$?\d)/i;
// Things that pasted text cannot stand in for
const UNPASTEABLE = new RegExp(
  `\\b(?:${MEDIA_WORD}|${alternatives(
    "link|site|website|page|pdf|deck|slides|product|demo|spreadsheet|file|homepage|presentation|repo|repository|notebook"
  )}|attach\\w*)\\b`,
  "i"
);
const PASTED_LENGTH = 150;

/** A sentence split where each further imperative verb begins. */
const imperativeClauses = (sentence: string, isQuestion: boolean): string[] => {
  const lead = isQuestion && !TRAILING_PLEASE.test(sentence) ? QUESTION_LEAD_IN : LEAD_IN;
  const strip = (text: string): string =>
    text.replace(lead, "").replace(PREREQUISITE, "").replace(lead, "");
  const head = strip(sentence);
  if (!OPENS_IMPERATIVE.test(head)) return [head];
  const clauses: string[] = [];
  let start = 0;
  for (const { index, 0: separator } of head.matchAll(CLAUSE_BREAK)) {
    if (!OPENS_DIRECTIVE.test(strip(head.slice(index + separator.length)))) continue;
    clauses.push(head.slice(start, index));
    start = index + separator.length;
  }
  clauses.push(head.slice(start));
  return clauses.map(strip);
};

const clausesOf = (text: string): string[][] =>
  [...text.matchAll(SENTENCE)].map((m) =>
    imperativeClauses(m[0], text[m.index + m[0].length] === "?")
  );

/** A stretch of a sentence and the content it names; a pointer in it belongs to that content. */
type Item = { text: string; references: string[] };

const namedBy = (clause: string): string | undefined =>
  clause.match(NAMED_CONTENT)?.[1] ??
  clause.match(SEE_NAMED)?.[1] ??
  clause.match(CHECK_NAMED)?.[1];

/** Every content item an imperative clause points the reader to, each with its own text. */
const itemsIn = (clause: string): Item[] => {
  const named = namedBy(clause);
  if (!named) return [];
  const also = [...clause.matchAll(ALSO_NAMED)];
  const head = clause.slice(0, also[0]?.index);
  const first = also.length ? namedBy(head) : named;
  return [
    { text: head, references: first ? [first] : [] },
    ...also.map((m, i) => ({
      text: clause.slice(m.index, also[i + 1]?.index),
      references: [m[1]],
    })),
  ];
};

const HAS_NOUN = new RegExp(`\\b${NOUN}(?![-\\w])`, "i");
const DETERMINER = /^(?:our|the|this|that|these|those|a|an)$/i;

// A compound only rules a span out when no content noun heads it
const isContent = (reference: string): boolean =>
  !JOB_POSTING.test(reference) &&
  (HAS_NOUN.test(reference) || reference.search(COMPOUND) === -1);

/** The reference without modifiers, so "file system article" is judged as an article. */
const headOf = (reference: string): string => reference.replace(COMPOUND, " ");

/** Narrows a matched span to determiner + adjectives + noun. */
const nounPhrase = (span: string): string => {
  const words = span.trim().split(/\s+/);
  const last = words[words.length - 1];
  const pointer = /^(?:above|below|attached|linked)$/i.test(last) ? words.pop() : undefined;
  let start = Math.max(words.length - 1, 0);
  while (start > 0 && !DETERMINER.test(words[start])) {
    if (new RegExp(`^${BREAKS_PHRASE}$`, "i").test(words[start - 1])) break;
    start--;
  }
  const phrase = words.slice(start).join(" ");
  // "it below" or "instructions attached" name nothing, so say what was likely pointed at
  const namesSomething =
    HAS_NOUN.test(phrase) || (words.length - start > 1 && DETERMINER.test(words[start]));
  if (!pointer || namesSomething) return phrase;
  return /^attached$/i.test(pointer) ? "the attachment" : "the link";
};

/** The first named content item that is not text pasted into the question itself. */
const findNamedContent = (prose: string, directives: string): string | undefined => {
  const search = (text: string, find: (sentence: string, isQuestion: boolean) => Item[]) => {
    for (const match of text.matchAll(SENTENCE)) {
      const end = match.index + match[0].length;
      const clauses = find(match[0], text[end] === "?");
      if (!clauses.some(({ references }) => references.length)) continue;
      const before = text.slice(0, match.index).trim();
      const after = text.slice(end).replace(/^[.!?;:\s]+/, "").trim();
      const isPasted = (part: string): boolean =>
        (ABOVE.test(part) && before.length >= PASTED_LENGTH) ||
        (BELOW.test(part) && after.length >= PASTED_LENGTH);
      // A pointer belongs to the item named beside it; otherwise the sentence shares it
      const owned = clauses.map(
        ({ text: item, references }) => references.length > 0 && isPasted(item)
      );
      const shared = !owned.some(Boolean) && isPasted(match[0]);
      for (const [i, { references }] of clauses.entries()) {
        const unseen = references.find(
          (r) => isContent(r) && (UNPASTEABLE.test(headOf(r)) || !(owned[i] || shared))
        );
        if (unseen) return unseen;
      }
    }
    return undefined;
  };

  return (
    search(directives, (sentence, isQuestion) =>
      imperativeClauses(sentence, isQuestion).flatMap(itemsIn)
    ) ??
    // These count wherever they appear in the sentence
    search(prose, (sentence) => [
      {
        text: sentence,
        references: [OPINION_OF_NAMED, AFTER_CONSUMING, BASED_ON, LOOKING_AT].flatMap(
          (pattern) => sentence.match(pattern)?.[1] ?? []
        ),
      },
    ])
  );
};

const MEDIA_KIND = new RegExp(`\\b(?:${MEDIA_WORD})\\b`, "i");

const kindOf = (named: string): UnseenContent["kind"] => {
  const reference = headOf(named);
  if (MEDIA_KIND.test(reference)) return "media";
  const files =
    /\b(?:doc|document|pdf|deck|slides|attach\w*|spreadsheet|file|brief|assignment|essay|handbook|case study|report|whitepaper|presentation|notebook)\b/i;
  if (files.test(reference)) {
    return "attachment";
  }
  return "link";
};

// Keeps balanced parentheses (wiki/Foo_(bar)); drops a wrapping ")" and trailing punctuation
const trimUrl = (url: string): string => {
  let depth = 0;
  let end = 0;
  for (; end < url.length; end++) {
    if (url[end] === "(") depth++;
    else if (url[end] === ")" && depth-- === 0) break;
  }
  return url.slice(0, end).replace(/[.,;:!?'"]+$/, "");
};

/**
 * Detects a question whose answer depends on content we cannot open
 * (a link, attachment, or media item the reader is told to look at).
 */
export const detectUnseenContent = (question: string): UnseenContent | null => {
  const urls: string[] = question.match(URL_PATTERN) ?? [];
  // URLs are removed first so words inside a path never count as a directive
  const prose = question
    .replace(URL_PATTERN, ` ${URL_MARK} `)
    // "our site in Austin" is a place (case-sensitive, so the place must be capitalised)
    .replace(/\b([Ss])ite(?= in [A-Z])/g, "$1ide");
  const explicit = urls.find((url) => EXPLICIT_URL.test(url));
  if (explicit && DIRECTIVE_OR_OPINION.test(prose)) {
    return { kind: "link", reference: trimUrl(explicit) };
  }

  const directives = prose.replace(HYPOTHETICAL, " ");
  const clauses = clausesOf(directives).flat();

  const bare = urls.find((url) => !EXPLICIT_URL.test(url));
  if (bare && (OPINION_ASK.test(prose) || clauses.some((c) => OPENS_DIRECTIVE.test(c)))) {
    return { kind: "link", reference: trimUrl(bare) };
  }

  const domain =
    clauses.map((c) => c.match(VISIT_DOMAIN)?.[1]).find(Boolean) ??
    prose.match(OPINION_OF_DOMAIN)?.[1];
  if (domain) return { kind: "link", reference: domain };

  const attachment = prose.match(ATTACHMENT)?.[0];
  if (attachment) return { kind: "attachment", reference: attachment };

  const media = prose.match(MEDIA)?.[0];
  if (media) return { kind: "media", reference: nounPhrase(media) };

  if (SEE_ATTACHMENT.test(prose)) {
    return { kind: "attachment", reference: "the attachment" };
  }

  const named = findNamedContent(prose, directives);
  if (named) {
    return { kind: kindOf(named), reference: nounPhrase(named) };
  }

  const speaker = clauses
    .map((clause) => clause.match(LISTEN_TO)?.[1])
    .find(Boolean)
    ?.trim();
  if (speaker && OPINION_ASK.test(prose)) {
    return { kind: "media", reference: speaker };
  }

  return null;
};

/** True only when the model's whole reply is the UNSEEN_CONTENT sentinel. */
export const isUnseenContentReply = (reply: string): boolean =>
  /^["'*_`]*UNSEEN_CONTENT["'*_`]*[.!?]?["'*_`]*$/.test(reply.trim());
