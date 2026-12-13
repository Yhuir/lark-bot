#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
Usage: deploy-remote.sh [--push] [--install] [--sync-history-library [--history-library-dir <path>]]
  --push                        Push the clean local deployment branch before connecting.
  --install                     Install or update NSSM configuration after syncing the local branch.
  --sync-history-library        Transfer private top-level .json files via SCP to replace the Windows library.
  --history-library-dir <path>  Override the source directory for --sync-history-library.
                                Defaults to HISTORY_LIBRARY_PATH (environment, then .env), or ./data/history-library.
  -h, --help                    Show this help.
Set DEPLOY_SSH_HOST and DEPLOY_REMOTE_DIR in the environment or .deploy.local.env.
HELP
}

fail() { printf '%s\n' "$*" >&2; exit 1; }

push=false
install=false
sync_history_library=false
history_library_dir=
# pnpm may forward its option separator to the script.
if [[ ${1-} == -- ]]; then shift; fi
while (( $# )); do
  case "$1" in
    --push) push=true ;;
    --install) install=true ;;
    --sync-history-library) sync_history_library=true ;;
    --history-library-dir)
      [[ -n ${2-} && $2 != --* ]] || fail '--history-library-dir requires a path.'
      history_library_dir=$2
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *) fail "Unknown argument: $1" ;;
  esac
  shift
done
if [[ -n $history_library_dir ]] && ! "$sync_history_library"; then
  fail '--history-library-dir requires --sync-history-library.'
fi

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
tmp_library=
trap 'rm -f -- "$tmp_bundle"; if [[ -n $tmp_library ]]; then rm -f -- "$tmp_library"; fi' EXIT
remote_bundle=".${tmp_bundle##*/}.bundle"
remote_library=".${tmp_bundle##*/}.history.tar.gz"

# Double quotes preserve spaces in Windows OpenSSH (cmd.exe). Reject characters
# expanded by cmd or PowerShell even inside quotes, and embedded quote delimiters.
for value in "$script" "$service" "$branch" "$remote_bundle" "$remote_library"; do
  case "$value" in
    *[\"\%\!\$\`]*|*[[:cntrl:]]*) fail 'Unsupported quote, shell expansion or control character in remote argument.' ;;
  esac
done
[[ $DEPLOY_SSH_HOST != -* && $service != -* && $branch != -* ]] || fail 'Host, service and branch must not start with a dash.'

if "$sync_history_library"; then
  if [[ -z $history_library_dir ]]; then
    history_library_dir=$(node -p 'const fs = require("node:fs"); const local = fs.existsSync(".env") ? require("node:util").parseEnv(fs.readFileSync(".env", "utf8")) : {}; (process.env.HISTORY_LIBRARY_PATH ?? local.HISTORY_LIBRARY_PATH)?.trim() || "./data/history-library";')
  fi
  [[ -d $history_library_dir ]] || fail "History library directory not found: $history_library_dir"
  tmp_library=$(mktemp "${TMPDIR:-/tmp}/lark-bot-history.XXXXXXXX")
  (
    cd -- "$history_library_dir"
    shopt -s nullglob dotglob
    set --
    for file in ./*.json; do
      if [[ -f $file && ! -L $file && $file != ./._* ]]; then set -- "$@" "$file"; fi
    done
    (( $# )) || fail "No .json files in history library directory: $history_library_dir"
    COPYFILE_DISABLE=1 tar -czf "$tmp_library" "$@"
  )
fi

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
if "$sync_history_library"; then
  scp "${ssh_args[@]}" -- "$tmp_library" "$DEPLOY_SSH_HOST:$remote_library"
  command+=" -HistoryLibraryArchive \"$remote_library\""
fi
if "$install"; then command+=' -Install'; fi
ssh "${ssh_args[@]}" -- "$DEPLOY_SSH_HOST" "$command"
