#!/usr/bin/env bash
set -euo pipefail

tag="v${VERSION:?Missing package version}"
case "$CHANNEL" in
  rc) prerelease=true; release_flags=(--prerelease --latest=false) ;;
  latest) prerelease=false; release_flags=(--latest) ;;
  *) echo "::error::Invalid npm channel"; exit 1 ;;
esac

# A retry can reuse a tag, but never move it or use a different commit.
refs=$(git ls-remote origin "refs/tags/$tag" "refs/tags/$tag^{}")
if [[ -z "$refs" ]]; then
  git tag "$tag" "$GITHUB_SHA"
  git push origin "refs/tags/$tag"
else
  # Prefer the peeled commit of an annotated tag.
  actual=$(awk '$2 ~ /\^\{\}$/ {peeled=$1} $2 !~ /\^\{\}$/ {direct=$1}
    END {print (peeled ? peeled : direct)}' <<<"$refs")
  if [[ "$actual" != "$GITHUB_SHA" ]]; then
    echo "::error::Tag $tag already points to a different commit; refusing to move it"
    exit 1
  fi
fi

# If release creation already succeeded, allow a retry without changing it.
if release=$(gh release view "$tag" --repo "$GITHUB_REPOSITORY" --json isDraft,isPrerelease,url); then
  if ! jq -e --argjson rc "$prerelease" '(.isDraft == false) and (.isPrerelease == $rc)' <<<"$release" >/dev/null; then
    echo "::error::Existing release has unexpected draft or prerelease status"
    exit 1
  fi
  jq -r '.url' <<<"$release"
  exit 0
fi

notes=()
if [[ -n "${RELEASE_NOTES:-}" ]]; then
  notes=(--notes "$RELEASE_NOTES")
elif [[ -f ".github/release-notes/$tag.md" ]]; then
  notes=(--notes-file ".github/release-notes/$tag.md")
else
  notes=(--generate-notes)
fi
gh release create "$tag" --repo "$GITHUB_REPOSITORY" --verify-tag --title "$tag" "${release_flags[@]}" "${notes[@]}"
