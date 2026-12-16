# Maintaining the Zoo fork

`TheZoo-House/tunarr` ships from `main`. The `upstream` remote points at
`chrisbenincasa/tunarr`. Merge stable upstream release commits into the fork
through pull requests. Keep the merge commits so Git can identify the last
upstream baseline on the next sync.

## Merge an upstream release

Add the upstream remote once with
`git remote add upstream https://github.com/chrisbenincasa/tunarr.git`. Set
`upstream_tag` to the verified upstream stable version. Fetch its tag into a
separate ref so an identically named Zoo release tag can coexist locally.

```sh
upstream_tag=v2026.11.3
git fetch --no-tags origin main
git fetch --no-tags upstream "refs/tags/$upstream_tag:refs/upstream/tags/$upstream_tag"
git switch -c "zoo/sync-$upstream_tag" origin/main
git merge --no-ff "refs/upstream/tags/$upstream_tag^{commit}"
```

When upstream adds migrations, renumber the Zoo migration by hand so it comes
after them, as the v2026.12.0 sync did with `0060_auto_skip_credits.sql`: move
its SQL file, journal entry and snapshot, and keep its key
(`migration1791922388`) in the migration provider. Do not run
`pnpm resolve-migrations` on it. That script regenerates the migration under a
new key, and Zoo databases that already applied the old key then refuse to
start because they hold a migration the build does not know.

Inspect the resulting Zoo diff against the fetched upstream commit. Preserve
the applied database migration and journal identity, credit-skip playback,
explicit source spans, quick Plex scans, and sparse-subtitle HLS behavior. Reconcile overlapping
upstream changes with the Zoo behavior tests. Keep the Zoo release workflow
when upstream changes its own publication workflow. Run the Build workflow
and the affected playback or migration checks before merging the sync PR with
a merge commit.

## Publish a Zoo image

Dispatch Release through GitHub Scheduler with the next Zoo CalVer tag and
the exact commit on `main`. For the first release after an upstream sync,
the version must advance beyond the previously shipped Zoo image and the
adopted upstream version. The workflow reuses a successful Build on that
commit or runs it, publishes the Linux amd64 image to
`ghcr.io/thezoo-house/tunarr`, and then creates the version tag. The GitHub
release records the image digest. Use that digest to verify the installed
image during rollout.
