# Releasing, deploying and rolling back

Two sites, one workflow (`.github/workflows/deploy.yml`):

| Target | URL | How it deploys |
| --- | --- | --- |
| `test` (staging) | https://test.1ink.us/clip-stacker/ | every push to `main`, or `workflow_dispatch` with `target: test` |
| `go` (production) | https://go.1ink.us/clip-stacker/ | `workflow_dispatch` with `target: go` only |

Each run is `checks` (the full Tests workflow) → `deploy` (`npm ci`, `npm run build`,
`deploy.py`) → `live-smoke` (waits until the live page's
`<meta name="clip-stacker-commit">` equals the run's commit, then runs
`e2e/live.spec.ts` against it). A run is green only when the live site serves the
commit that was built and the smoke is clean.

## Cutting a release

1. **Freeze `main`**: no merges until the tag is out.
2. **Version**: set `package.json` / `package-lock.json` `version` to `X.Y.Z`
   (`npm version X.Y.Z --no-git-tag-version`) and add `docs/releases/vX.Y.Z.md`
   (the GitHub Release body). Merge that PR; its push deploys staging.
3. **Release candidate**: tag the merge commit and push the tag.

   ```bash
   git tag -a vX.Y.Z-rc.1 -m "vX.Y.Z-rc.1" <merge-sha>
   ```

   ```bash
   git push origin vX.Y.Z-rc.1
   ```

   Run Deploy from the tag with `target: test` (Actions → Deploy → Run
   workflow → "Use workflow from: Tags / vX.Y.Z-rc.1"), or:

   ```bash
   gh api -X POST repos/ford442/clip_stacker/actions/workflows/deploy.yml/dispatches -f ref=vX.Y.Z-rc.1 -f 'inputs[target]=test'
   ```

   It must be green: build, live SHA check, live smoke. Also run the viewport
   screenshots (1440x900, 1280x720, ≤ 1100 px) against staging.
4. **Final tag** `vX.Y.Z` on the same commit (an RC that needed a fix gets
   `-rc.2` on the fix commit first), push it, then publish the GitHub Release
   from `docs/releases/vX.Y.Z.md`.
5. **Production**: dispatch Deploy from `vX.Y.Z` with `target: go`. Its
   live-smoke job runs against `go.1ink.us`.
6. **Verify by hand** (the job already does this; record it in the report):

   ```bash
   curl -s https://go.1ink.us/clip-stacker/ | grep -o 'clip-stacker-commit" content="[^"]*'
   ```

   ```bash
   git rev-parse vX.Y.Z^{commit}
   ```

   ```bash
   curl -sI https://go.1ink.us/clip-stacker/ | grep -iE '^(cross-origin|content-security-policy|cache-control)'
   ```

   The two SHAs are equal; COOP `same-origin`, COEP `require-corp` and the CSP
   are each sent once.

## Rollback

Redeploy the previous tag. Preferred, from CI (it builds, deploys and proves the
SHA):

```bash
gh api -X POST repos/ford442/clip_stacker/actions/workflows/deploy.yml/dispatches -f ref=vPREV -f 'inputs[target]=go'
```

By hand, from a clean checkout with `DEPLOY_TOKEN` set:

```bash
git checkout vPREV && npm ci && npm run build && DEPLOY_TARGET=go python3 deploy.py
```

Things to know:

- **`deploy.py` never deletes remote files.** The newer release's hashed
  assets stay on the host; nothing links them, so they are harmless. Every
  unhashed entry (`index.html`, `assets/utf16-boot.js`, `wasm/`, worklets,
  `.htaccess`, …) is always re-uploaded, so the old build's entries replace the
  new ones even when their sizes match.
- **The page caches nothing stale across a rollback**: HTML and unhashed
  js / wasm are `no-cache` (revalidated), and hashed assets are immutable under
  their own names.
- **Render cache**: keys include `BUILD_ID`, so a rolled-back build never reads
  segments the newer build wrote (they age out by LRU).
- **Projects**: a project saved by the newer build may carry fields the older
  one ignores. Loading is tolerant, but saving it again from the old build drops
  those fields. Say so in the rollback notice if the newer release added
  project fields.
- **Verify** with the SHA check in step 6 against `vPREV^{commit}`.

A rollback that needs a whole tag older than one that changed `public/.htaccess`
also rolls back the header rules; see `docs/delivery.md` → *Rollback*.

## Rehearsal log

| Date | Site | From → to | Result |
| --- | --- | --- | --- |
| _(fill in on each rehearsal: dispatch run link, live SHA before / after)_ | | | |
