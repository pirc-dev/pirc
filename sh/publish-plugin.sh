#!/bin/bash
# Publishes a built Claude Code or Codex plugin to its own public
# repository, from which the agent installs it (claude-code/plugin/README.md,
# codex/plugin/README.md).
#
#   PIRC_MARKETPLACE_URL=<repository-url> sh/build.sh claude-code <plugin-dir>
#   sh/publish-plugin.sh [--force] <plugin-dir> <checkout>
#
# <plugin-dir> is what `sh/build.sh claude-code` or `sh/build.sh codex`
# wrote, from a release or test tag: a build of any other commit (-dev) or
# of a changed tree (.dirty) is refused, as pircd never hands over to it.
# A version not above the published one is refused too, as a build of an
# older commit would replace a newer one; --force publishes it anyway. <checkout> is a clone of the plugin's repository,
# clean and on its default branch; its contents are replaced by the plugin,
# committed and pushed. Nothing is committed when it is the same as what is
# there.
set -euo pipefail

die() { echo "publish-plugin: $*" >&2; exit 1; }

force=
[ "${1:-}" = --force ] && { force=1; shift; }
[ $# -eq 2 ] || die "usage: sh/publish-plugin.sh [--force] <plugin-dir> <checkout>"
dir=$1 checkout=$2

manifest=
for m in .claude-plugin/plugin.json .codex-plugin/plugin.json; do
  [ -f "$dir/$m" ] && manifest=$m
done
[ -n "$manifest" ] || die "no plugin in $dir"
! grep -q '<marketplace-url>' "$dir/README.md" || die "$dir was built without PIRC_MARKETPLACE_URL"
version=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version' "$dir/$manifest")
name=$(basename "$(git -C "$checkout" remote get-url origin)" .git)
built=$(cat "$dir/.pirc-version" 2>/dev/null) || die "$dir does not say which PiRC version it was built from"
case $built in
  *-dev* | *.dirty) die "$dir was built from $built, not a release or test tag: build it from one" ;;
esac

git -C "$checkout" rev-parse --git-dir >/dev/null 2>&1 || die "not a git checkout: $checkout"
[ -z "$(git -C "$checkout" status --porcelain)" ] || die "$checkout has uncommitted changes"
# A new repository has nothing to pull.
if git -C "$checkout" rev-parse --verify --quiet HEAD >/dev/null; then
  git -C "$checkout" pull --ff-only --quiet
fi

# Only a newer version replaces the published one: an older commit's build
# has a lower number.
if [ -f "$checkout/$manifest" ] && [ -z "$force" ]; then
  published=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version' "$checkout/$manifest")
  node -e '
    const [a, b] = process.argv.slice(1).map((v) => v.split(".").map(Number));
    const newer = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    process.exit(newer > 0 ? 0 : 1);
  ' "$version" "$published" || die "$name has $published published, and $version is not newer: --force to publish it anyway"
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
