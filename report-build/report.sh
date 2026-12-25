#!/usr/bin/env bash
# A report must never fail or hold up a release: every path exits 0.
[[ $GITHUB_REF == refs/heads/* ]] || exit 0

if ! body=$(jq -cn --argjson run_number "$GITHUB_RUN_NUMBER" --arg branch "$GITHUB_REF_NAME" \
  --arg commit "$GITHUB_SHA" --arg state "$BUILD_STATE" --arg failed_job "$FAILED_JOB" \
  '{run_number: $run_number, branch: $branch, commit: $commit, state: $state, failed_job: $failed_job}'); then
  echo "::warning::build report ($BUILD_STATE) was not sent: could not write the request"
  exit 0
fi
url="${API_URL%/}/v1/publishers/$PUBLISHER_SLUG/plugins/$PLUGIN_ID/builds/$GITHUB_RUN_ID/$GITHUB_RUN_ATTEMPT"

for try in 1 2 3; do
  # The key goes through stdin, so it is never part of a command line.
  status=$(printf 'X-API-Key: %s\n' "$API_KEY" | curl -s -o /dev/null -w '%{http_code}' \
    --max-time "${REPORT_TIMEOUT:-10}" -X PUT -H @- -H 'Content-Type: application/json' \
    --data "$body" "$url") || status=000
  case $status in
    2??) exit 0 ;;
    404)
      echo "::notice::build report ($BUILD_STATE) not taken: HTTP 404, the marketplace may not know this route yet"
      exit 0
      ;;
    000 | 429 | 5??) [[ $try == 3 ]] || sleep 1 ;;
    *) break ;;
  esac
done
echo "::warning::build report ($BUILD_STATE) did not get through: HTTP $status"
exit 0
