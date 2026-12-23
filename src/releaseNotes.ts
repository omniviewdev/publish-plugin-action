// The marketplace's release notes rule, ported from its
// ui/src/lib/releaseNotes.ts and api/internal/services/release_notes.go.
// The server has the last word.

const EXAMPLE = '- Fix pod log streaming after a reconnect\n- Add a namespace filter to the events view';

export type ReleaseNotesReason = 'empty' | 'headings_only' | 'comments_only' | 'no_text';

const comment = /<!--[\s\S]*?(?:-->|$)/g;
const atxHeading = /^ {0,3}#{1,6}(?:[ \t].*)?$/;
const setextUnderline = /^ {0,3}(?:=+|-+)[ \t]*$/;
const listOrQuote = /^ {0,3}(?:[-+*>]|\d+[.)])(?:[ \t]|$)/;
const letterOrDigit = /[\p{L}\p{N}]/u;
const semver =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * A stable release is a semver version with no prerelease suffix and no feature
 * channel. An invalid version is left for the server to reject as such.
 */
export function releaseNotesRequired(version: string, channel?: string): boolean {
  const match = semver.exec(version);
  return !channel && match !== null && !match[1];
}

function lines(text: string): string[] {
  return text.split('\n').map((line) => line.replace(/\r+$/, ''));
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
  file: string
): string {
  const source = file ? `changelog-file ${file}` : 'the changelog input';
  const found: Record<ReleaseNotesReason, string> = {
    empty: file ? `${source} is empty` : 'no release notes were passed (changelog and changelog-file are unset or blank)',
    headings_only: `${source} has only headings, with no text under them`,
    comments_only: `${source} has only HTML comments, which are not published`,
    no_text: `${source} has no letters or digits outside headings and comments`,
  };
  const suggested = `release-notes/${version}.md`;
  const repair = file
    ? `Add lines like these to ${file} and publish again.`
    : `Write the notes in ${suggested}, commit the file, and add this input under \`with:\` in your publish workflow` +
      `${reason === 'empty' ? '' : ', in place of changelog'}:\n  changelog-file: ${suggested}`;
  return (
    `Release notes required: ${pluginId}@${version} was not published because ${found[reason]}. ` +
    'No submission was created and nothing was uploaded.\n' +
    `A stable release needs text that says what changed, for example:\n${EXAMPLE}\n${repair}`
  );
}
