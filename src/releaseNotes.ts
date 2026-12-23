// The marketplace's release notes rule, ported from its
// ui/src/lib/releaseNotes.ts and api/internal/services/release_notes.go.
// The server has the last word.

const EXAMPLE = '- Fix pod log streaming after a reconnect\n- Add a namespace filter to the events view';

export type ReleaseNotesReason = 'empty' | 'headings_only' | 'comments_only' | 'no_text';

const comment = /<!--[\s\S]*?(?:-->|$)/g;
// Go's `.` also matches \r, U+2028 and U+2029.
const atxHeading = /^ {0,3}#{1,6}(?:[ \t][^\n]*)?$/;
const setextUnderline = /^ {0,3}(?:=+|-+)[ \t]*$/;
const listOrQuote = /^ {0,3}(?:[-+*>]|\d+[.)])(?:[ \t]|$)/;
const letterOrDigit = /[\p{L}\p{N}]/u;
const semver =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * A stable release has no prerelease suffix and no feature channel. As on the
 * server, anything that is not a valid prerelease counts as stable.
 */
export function releaseNotesRequired(version: string, channel?: string): boolean {
  return !channel && !semver.exec(version)?.[1];
}

function lines(text: string): string[] {
  // Not /\r+$/, which takes quadratic time on long runs of \r.
  return text.split('\n').map((line) => {
    let end = line.length;
    while (line[end - 1] === '\r') end--;
    return line.slice(0, end);
  });
}

function hasReleaseText(changelog: string): boolean {
  // Whether the open paragraph has text. It is undecided until the next line
  // shows that the paragraph is not a setext heading.
  let pending = false;
  for (const line of lines(changelog.replace(/^\uFEFF/, '').replace(comment, ''))) {
    const text = letterOrDigit.test(line);
    if (pending && setextUnderline.test(line)) {
      pending = false;
    } else if (!line.trim() || atxHeading.test(line)) {
      if (pending) return true;
    } else if (listOrQuote.test(line)) {
      if (pending || text) return true;
    } else {
      pending = pending || text;
    }
  }
  return pending;
}

/** Why a changelog does not count as release notes, or null when it does. */
export function releaseNotesReason(changelog: string): ReleaseNotesReason | null {
  if (hasReleaseText(changelog)) return null;
  if (!changelog.trim()) return 'empty';
  const rest = changelog.replace(comment, '').trim();
  if (!rest) return 'comments_only';
  const found = lines(rest);
  const heading = found.some((line, i) =>
    atxHeading.test(line) || (i > 0 && letterOrDigit.test(found[i - 1]) && setextUnderline.test(line)));
  return heading ? 'headings_only' : 'no_text';
}

/** The whole refusal: what was found, what good notes look like, and what to change. */
export function releaseNotesProblem(
  reason: ReleaseNotesReason,
  pluginId: string,
  version: string,
  file: string,
  rawVersion: string
): string {
  const source = file ? `changelog-file ${file}` : 'the changelog input';
  const found: Record<ReleaseNotesReason, string> = {
    empty: file ? `${source} is empty` : 'no release notes were passed (changelog and changelog-file are unset or blank)',
    headings_only: `${source} has only headings, with no text under them`,
    comments_only: `${source} has only HTML comments, which are not published`,
    no_text: `${source} has no letters or digits outside headings and comments`,
  };
  // Named as the workflow's version expression would give it, `v` included.
  const suggested = `release-notes/${rawVersion}.md`;
  const repair = file
    ? `Add lines like these to ${file} and publish again.`
    : `Write the notes for this release in ${suggested}, commit the file, and add changelog-file under \`with:\` ` +
      `in your publish workflow${reason === 'empty' ? '' : ', in place of changelog'}. Build the path from the same ` +
      'expression as `version`, so that it changes with each release. For example:\n' +
      '  version: ${{ github.ref_name }}\n  changelog-file: release-notes/${{ github.ref_name }}.md';
  return (
    `Release notes required: ${pluginId}@${version} was not published because ${found[reason]}. ` +
    'No submission was created and nothing was uploaded.\n' +
    `A stable release needs text that says what changed, for example:\n${EXAMPLE}\n${repair}\n` +
    'A tag-triggered workflow reads the notes from the tagged commit, so commit them before you tag.'
  );
}
