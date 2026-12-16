#!/usr/bin/env bash
# The one model call of the read-only review (engine/review-read-only.mjs).
# It uses the engine as a library: review_llm only, never the repair, CI or
# merge main().
#
# In:  REVIEW_PROMPT, REVIEW_INPUT (files) and REVIEW_OUTPUT (an existing
#      directory), plus what the engine itself needs. The engine is the
#      pr-review.sh beside this file: no variable names another, so the
#      revision of the action is the revision of the engine it runs.
# Out: response.json (the extracted review), raw-response.json (the provider's
#      raw answer) and model.json (which tier and model answered).
# Exit 2 means no tier answered. Any other failure is this wrapper's own.
set -euo pipefail
: "${REVIEW_PROMPT:?}" "${REVIEW_INPUT:?}" "${REVIEW_OUTPUT:?}"
engine_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PR_REVIEW_LIBRARY_MODE=1
# Nobody is auto-merged from here, and the advisory GitHub Models arm is never
# handed a token: only the paid tier may issue a verdict.
export AUTOMERGE_AUTHORS=''
export GITHUB_MODELS_TOKEN=''
# shellcheck source=engine/pr-review.sh
source "$engine_dir/pr-review.sh"
if ! review_llm "$(cat "$REVIEW_PROMPT")" "$(cat "$REVIEW_INPUT")"; then
  # The engine's one line on why the paid tier did not answer, at the end of
  # stderr (only the engine's own exit cleanup logs after it). The caller reads
  # the last such line to class the failure, and quotes the tail of stderr in
  # its message. Never the key or the prompt (the engine keeps them out of it).
  [ -n "${LLM_PAID_FAILURE:-}" ] && echo "Paid tier: ${LLM_PAID_FAILURE}" >&2
  exit 2
fi
# The library's EXIT cleanup deletes its scratch files and WORK_DIR. Copy out first.
cp "$FIXES_FILE" "$REVIEW_OUTPUT/response.json"
# The provider's raw answer too, so the caller can tell the model's own complete
# JSON from the engine's last-resort extraction (a cut-off or prose answer read
# as a clean review). Not optional: an engine that no longer keeps it in
# RESPONSE_FILE fails here, loudly, never quietly.
cp "$RESPONSE_FILE" "$REVIEW_OUTPUT/raw-response.json"
# paidFailure is set when a fallback tier answered because the paid tier did
# not; the caller names it in the "may not issue a verdict" failure.
jq -n --arg tier "$LLM_USED_TIER" --arg model "$LLM_USED_MODEL" --arg paid "${LLM_PAID_FAILURE:-}" \
  '{tier: $tier, model: $model} + (if $paid == "" then {} else {paidFailure: $paid} end)' > "$REVIEW_OUTPUT/model.json"
