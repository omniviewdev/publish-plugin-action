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

# Without a key, the job's GitHub OIDC token buys a token for this run alone.
# Tokens reach curl and jq through stdin or the environment, never a command line.
if [[ -z $API_KEY ]]; then
  not_sent="::warning::build report ($BUILD_STATE) was not sent:"
  if [[ -z ${ACTIONS_ID_TOKEN_REQUEST_URL:-} || -z ${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-} ]]; then
    echo "$not_sent give this job \`permissions: id-token: write\`, or set \`api-key\`."
    exit 0
  fi
  token_url="${API_URL%/}/v1/trust/token"
  audience=$(jq -rn --arg audience "${OIDC_AUDIENCE:-https://mkt.omniview.dev}" '$audience | @uri')
  for try in 1 2 3; do
    # GitHub's token works once, so every try asks for a new one.
    id_token=$(printf 'Authorization: bearer %s\n' "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" |
      curl -s --max-time "${REPORT_TIMEOUT:-10}" -H @- "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=$audience" |
      jq -r '.value // empty')
    if [[ -z $id_token ]]; then
      echo "$not_sent GitHub gave no ID token"
      exit 0
    fi
    echo "::add-mask::$id_token"
    response=$(ID_TOKEN=$id_token jq -cn '{token: env.ID_TOKEN, publisher: env.PUBLISHER_SLUG, plugin: env.PLUGIN_ID}' |
      curl -s -w '\n%{http_code}' --max-time "${REPORT_TIMEOUT:-10}" -X POST \
        -H 'Content-Type: application/json' --data-binary @- "$token_url") || response=$'\n000'
    status=${response##*$'\n'}
    case $status in
      000 | 429 | 503) [[ $try == 3 ]] || sleep 1 ;;
      *) break ;;
    esac
  done
  reply=${response%$'\n'*}
  if [[ $status == 2?? ]]; then
    API_KEY=$(printf '%s' "$reply" | jq -r '.data.token // empty')
  fi
  if [[ ! $API_KEY =~ ^omni_st_[0-9A-Za-z]+$ ]]; then
    # One line, so server text cannot start a workflow command.
    why=$(printf '%s' "$reply" | jq -r '[.code, .message, .hint] | map(strings) | join(" ") | gsub("[\r\n]+"; " ")' 2>/dev/null)
    echo "$not_sent the token exchange failed: HTTP $status $why"
    exit 0
  fi
  echo "::add-mask::$API_KEY"
  trap 'printf "X-API-Key: %s\n" "$API_KEY" |
    curl -s -o /dev/null --max-time "${REPORT_TIMEOUT:-10}" -X DELETE -H @- "$token_url"' EXIT
fi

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
