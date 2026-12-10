#!/bin/bash
# Publishes a built Claude Code or Codex plugin to its own public
# repository, from which the agent installs it (claude-code/plugin/README.md,
# codex/plugin/README.md).
#
#   PIRC_MARKETPLACE_URL=<repository-url> sh/build.sh claude-code <plugin-dir>
#   sh/publish-plugin.sh <plugin-dir> <checkout>
#
# <plugin-dir> is what `sh/build.sh claude-code` or `sh/build.sh codex`
# wrote, from any commit. <checkout> is a clone of the plugin's repository,
# clean and on its default branch; its contents are replaced by the plugin,
# committed and pushed. Nothing is committed when it is the same as what is
# there.
set -euo pipefail

die() { echo "publish-plugin: $*" >&2; exit 1; }

[ $# -eq 2 ] || die "usage: sh/publish-plugin.sh <plugin-dir> <checkout>"
dir=$1 checkout=$2

manifest=
for m in .claude-plugin/plugin.json .codex-plugin/plugin.json; do
  [ -f "$dir/$m" ] && manifest=$m
done
[ -n "$manifest" ] || die "no plugin in $dir"
! grep -q '<marketplace-url>' "$dir/README.md" || die "$dir was built without PIRC_MARKETPLACE_URL"
version=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version' "$dir/$manifest")
name=$(basename "$(git -C "$checkout" remote get-url origin)" .git)

git -C "$checkout" rev-parse --git-dir >/dev/null 2>&1 || die "not a git checkout: $checkout"
[ -z "$(git -C "$checkout" status --porcelain)" ] || die "$checkout has uncommitted changes"
# A new repository has nothing to pull.
if git -C "$checkout" rev-parse --verify --quiet HEAD >/dev/null; then
  git -C "$checkout" pull --ff-only --quiet
fi

# Everything but .git is the plugin's.
find "$checkout" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
cp -R "$dir/." "$checkout/"
git -C "$checkout" add -A
if git -C "$checkout" diff --cached --quiet; then
  echo "$name $version: the same as what is published, nothing to do"
  exit 0
fi
git -C "$checkout" commit --quiet -m "$name $version, built from PiRC $(git rev-parse --short HEAD)"
git -C "$checkout" push --quiet origin HEAD
echo "published $name $version: $(git -C "$checkout" rev-parse --short HEAD)"
