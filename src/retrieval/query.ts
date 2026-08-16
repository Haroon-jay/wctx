/**
 * FTS5 query construction.
 *
 * User and agent queries are natural language, but the FTS5 MATCH argument is a *query language*.
 * Passing text straight through fails in ways that look like bugs in the product:
 *
 *   upload-sdk-demo          → "no such column: demo"   (bareword parsed as an operator/column filter)
 *   uploadDocument:  → syntax error near ":"    (column filter syntax)
 *   what about "retry"?  → unbalanced quote
 *   session AND          → syntax error at EOF
 *
 * So we never pass raw text to MATCH. Each token is extracted, double-quoted (with embedded
 * quotes doubled, which is FTS5's escape), and joined with an explicit operator. Quoting also
 * neutralises the operator keywords AND / OR / NOT / NEAR, which a user might type as ordinary
 * words ("retry OR fail" should look for those three words, not run a boolean query).
 */

/** FTS5 operator keywords, which must be quoted when they appear as ordinary search words. */
const FTS_KEYWORDS = new Set(['and', 'or', 'not', 'near']);

/**
 * Stopwords, dropped from the query.
 *
 * This is a correctness fix, not an optimisation. Queries arrive as natural-language questions
 * ("Has document upload expiration been investigated?") and are matched with OR semantics, so a
 * single common word makes *every* document a candidate: "quantum tunnelling in the build pipeline"
 * matched all stored evidence purely on "in" and "the", and normalized relevance then presented the
 * least-bad of those as a confident top hit. Feeding an agent irrelevant evidence is worse than
 * returning nothing.
 *
 * The list is deliberately small and English-only — it removes grammatical glue, never anything
 * that could be a domain term. Note that `error`, `fail`, `session`, and similar are *not* here.
 */
const STOPWORDS = new Set([
  'a',
  'about',
  'after',
  'all',
  'also',
  'am',
  'an',
  'and',
  'any',
  'are',
  'as',
  'at',
  'be',
  'because',
  'been',
  'before',
  'being',
  'but',
  'by',
  'can',
  'could',
  'did',
  'do',
  'does',
  'doing',
  'done',
  'for',
  'from',
  'had',
  'has',
  'have',
  'having',
  'he',
  'her',
  'here',
  'him',
  'his',
  'how',
  'i',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'just',
  'may',
  'me',
  'might',
  'more',
  'most',
  'must',
  'my',
  'no',
  'nor',
  'of',
  'on',
  'only',
  'or',
  'other',
  'our',
  'out',
  'over',
  'own',
  'same',
  'she',
  'should',
  'so',
  'some',
  'such',
  'than',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'to',
  'too',
  'under',
  'up',
  'us',
  'very',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'while',
  'who',
  'whom',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
]);

const isStopword = (token: string): boolean => STOPWORDS.has(token.toLowerCase());

/**
 * Removes stopwords, but never everything: a query made only of stopwords keeps its tokens, because
 * returning "no searchable terms" for `"how"` would be less useful than searching for it.
 */
function dropStopwords(tokens: string[]): string[] {
  const content = tokens.filter((token) => token.includes(' ') || !isStopword(token));
  return content.length > 0 ? content : tokens;
}

/**
 * Splits query text into searchable tokens.
 *
 * `-` and `_` are kept inside tokens because identifiers and file names rely on them
 * (`session-expired`, `upload_session_image`), matching the `tokenchars` setting on the FTS
 * tables. `.` and `/` are kept so that `src/upload/uploadDocument.ts` survives as a phrase.
 */
export function tokenizeQuery(input: string): string[] {
  const quoted: string[] = [];
  // Preserve explicit "quoted phrases" from the user as single tokens.
  const withoutPhrases = input.replace(/"([^"]+)"/g, (_match, phrase: string) => {
    quoted.push(phrase.trim());
    return ' ';
  });

  const bare = withoutPhrases
    .split(/[^\p{L}\p{N}\-_./]+/u)
    .map((token) => token.replace(/^[-_.]+|[-_.]+$/g, ''))
    .filter((token) => token.length > 0);

  return [...quoted.filter((phrase) => phrase.length > 0), ...bare];
}

const quote = (token: string): string => `"${token.replaceAll('"', '""')}"`;

export interface MatchQueryOptions {
  /**
   * `or` (default) ranks documents containing any token, which is what a user expects from a
   * search box: a five-word question should not require all five words to appear.
   * `and` is available for precision-oriented callers.
   */
  operator?: 'and' | 'or';
  /**
   * Also match tokens by prefix (`upload*`). Helps with `uploadSession` finding
   * `uploadDocument`, at the cost of some precision.
   */
  prefix?: boolean;
  /** Restrict the match to specific FTS columns, e.g. `['title', 'body']`. */
  columns?: string[];
}

/**
 * Builds a safe FTS5 MATCH expression, or `undefined` when the input has no searchable tokens
 * (in which case the caller should skip the FTS query rather than send a syntax error).
 */
export function toMatchQuery(input: string, options: MatchQueryOptions = {}): string | undefined {
  const tokens = dropStopwords(tokenizeQuery(input));
  if (tokens.length === 0) return undefined;

  const operator = options.operator ?? 'or';
  const terms = tokens.map((token) => {
    const quotedToken = quote(token);
    // A prefix wildcard must sit outside the quotes: "upload"* is valid, "upload*" is literal.
    const withPrefix =
      options.prefix === true && !token.includes(' ') && !FTS_KEYWORDS.has(token.toLowerCase())
        ? `${quotedToken}*`
        : quotedToken;
    return withPrefix;
  });

  const expression = terms.join(operator === 'and' ? ' AND ' : ' OR ');

  if (options.columns !== undefined && options.columns.length > 0) {
    // {col1 col2} : (expr) restricts the whole expression to a column set.
    const columnSet = options.columns.filter((column) => /^[a-z_][a-z0-9_]*$/i.test(column));
    if (columnSet.length > 0) return `{${columnSet.join(' ')}} : (${expression})`;
  }

  return expression;
}

/**
 * Terms as plain lowercase strings, for overlap scoring against file paths and symbols where FTS
 * ranking is not involved.
 */
export function queryTerms(input: string): string[] {
  return tokenizeQuery(input)
    .flatMap((token) => token.split(/\s+/))
    .map((token) => token.toLowerCase())
    .filter((token) => token.length > 1 && !FTS_KEYWORDS.has(token) && !isStopword(token));
}
