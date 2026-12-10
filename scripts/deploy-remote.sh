#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
Usage: deploy-remote.sh [--push] [--install]
  --push     Push the clean local deployment branch before connecting.
  --install  Install or update NSSM configuration after syncing the local branch.
  -h, --help Show this help.
Set DEPLOY_SSH_HOST and DEPLOY_REMOTE_DIR in the environment or .deploy.local.env.
HELP
}

fail() { printf '%s\n' "$*" >&2; exit 1; }

push=false
install=false
# pnpm may forward its option separator to the script.
if [[ ${1-} == -- ]]; then shift; fi
for arg in "$@"; do
  case "$arg" in
    --push) push=true ;;
    --install) install=true ;;
    -h|--help) usage; exit 0 ;;
    *) fail "Unknown argument: $arg" ;;
  esac
done

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
if [[ -f .deploy.local.env ]]; then
  # Save explicitly supplied environment values before sourcing local defaults.
  set --
  for name in DEPLOY_SSH_HOST DEPLOY_REMOTE_DIR DEPLOY_SSH_KEY DEPLOY_SERVICE_NAME DEPLOY_BRANCH; do
    if [[ ${!name+x} ]]; then set -- "$@" "$name=${!name}"; fi
  done
  source ./.deploy.local.env
  if (( $# )); then export "$@"; fi
fi

if [[ -z ${DEPLOY_SSH_HOST:-} || -z ${DEPLOY_REMOTE_DIR:-} ]]; then
  cat >&2 <<'EXAMPLE'
Missing DEPLOY_SSH_HOST or DEPLOY_REMOTE_DIR. Example .deploy.local.env:
DEPLOY_SSH_HOST='user@host.example'
DEPLOY_REMOTE_DIR='D:\Services\lark-bot'
EXAMPLE
  exit 1
fi
service=${DEPLOY_SERVICE_NAME:-LarkBot}
branch=${DEPLOY_BRANCH:-main}
script="${DEPLOY_REMOTE_DIR%\\}\\scripts\\deploy-win.ps1"
git show-ref --verify --quiet "refs/heads/$branch" || fail "Local branch $branch does not exist."
tmp_bundle=$(mktemp "${TMPDIR:-/tmp}/lark-bot-deploy.XXXXXXXX")
trap 'rm -f -- "$tmp_bundle"' EXIT
remote_bundle=".${tmp_bundle##*/}.bundle"

# Double quotes preserve spaces in Windows OpenSSH (cmd.exe). Reject characters
# expanded by cmd or PowerShell even inside quotes, and embedded quote delimiters.
for value in "$script" "$service" "$branch" "$remote_bundle"; do
  case "$value" in
    *[\"\%\!\$\`]*|*[[:cntrl:]]*) fail 'Unsupported quote, shell expansion or control character in remote argument.' ;;
  esac
done
[[ $DEPLOY_SSH_HOST != -* && $service != -* && $branch != -* ]] || fail 'Host, service and branch must not start with a dash.'

ssh_args=(-o BatchMode=yes -o ConnectTimeout=15)
if [[ -n ${DEPLOY_SSH_KEY:-} ]]; then
  key=$DEPLOY_SSH_KEY
  if [[ $key == '~/'* ]]; then key="$HOME/${key#\~/}"; fi
  ssh_args+=(-i "$key" -o IdentitiesOnly=yes)
fi
if "$push"; then
  current=$(git branch --show-current)
  [[ $current == "$branch" ]] || fail "Push requires the local branch $branch."
  changes=$(git status --porcelain)
  [[ -z $changes ]] || fail 'Push requires a clean working tree.'
  git push origin "$branch"
fi

git bundle create "$tmp_bundle" "refs/heads/$branch"
scp "${ssh_args[@]}" -- "$tmp_bundle" "$DEPLOY_SSH_HOST:$remote_bundle"

command="powershell -NoProfile -ExecutionPolicy Bypass -File \"$script\" -ServiceName \"$service\" -Branch \"$branch\" -BundlePath \"$remote_bundle\""
if "$install"; then command+=' -Install'; fi
ssh "${ssh_args[@]}" -- "$DEPLOY_SSH_HOST" "$command"
