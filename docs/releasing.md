# Releasing

For maintainers. Ground Control ships as:

- **npm:** one package, [`@selucus/groundcontrol`](https://www.npmjs.com/package/@selucus/groundcontrol), with the `groundcontrol`, `gctl` and `groundcontrol-mcp` commands. It holds the core daemon, CLI, MCP server and the built dashboard.
- **Homebrew:** `brew install selucus/tap/groundcontrol`, a formula in the [Selucus/homebrew-tap](https://github.com/Selucus/homebrew-tap) repo that installs the npm tarball. The source of truth is [`packaging/homebrew/groundcontrol.rb`](../packaging/homebrew/groundcontrol.rb).
- **GitHub Release:** the npm tarball, its sha256 and the tray app's `.dmg`.
- **MCP Registry:** [`server.json`](../server.json) lists the MCP server as `io.github.Selucus/groundcontrol` on [registry.modelcontextprotocol.io](https://registry.modelcontextprotocol.io), pointing at the npm package (`npx -y @selucus/groundcontrol mcp`).

## How the npm package is built

`packages/groundcontrol` is the only package that gets published. The workspace packages (`@groundcontrol/shared`, `core`, `cli`, `mcp`, `web`) stay private. `pnpm build` compiles them with `tsc`, builds the dashboard with Vite, and then runs [`packages/groundcontrol/build.mjs`](../packages/groundcontrol/build.mjs). That script uses [rolldown](https://rolldown.rs) (already in the lockfile through Vite) to bundle their compiled output, and every third-party module they import, into:

```
packages/groundcontrol/
  package.json              name, version, bin, and the only runtime dependency: better-sqlite3
  dist/cli.js               groundcontrol, gctl
  dist/daemon.js            groundcontrol-core (the CLI starts it under launchd/systemd/pidfile)
  dist/mcp.js               groundcontrol-mcp
  dist/chunks/*.js          code shared by the three entry points
  dist/web/                 the dashboard, served by core
  dist/THIRD_PARTY_LICENSES.md   licences of everything bundled, dashboard included (generated)
  README.md LICENSE CHANGELOG.md  copied from the repo root by build.mjs (gitignored)
```

Notes:

- **What stays external:** whatever is in `packages/groundcontrol/package.json` `dependencies`. Today that's only `better-sqlite3`, a native module. Everything else (hono, ws, pino, chokidar, yaml, zod, fast-glob, commander, the MCP SDK…) is bundled. `build.mjs` fails if an external's version range differs from the workspace package that uses it. If you add a native dependency to a workspace package, add it there too.
- **Paths:** `bundled()` in `packages/cli/src/system.ts` finds the entry points: siblings in `dist/` when installed from the package, or each workspace package's `dist/` in a checkout. Core serves the dashboard from `dist/web` (`webDir()` in `packages/core/src/api.ts`). Under Homebrew, `bundled()` prefers `<prefix>/opt/groundcontrol/…` over the versioned `Cellar/…` keg, so the LaunchAgent keeps working after `brew upgrade`.
- **Bins:** npm, pnpm and Homebrew link the bins. In an installed package, `gctl setup` doesn't create symlinks of its own. It only does that in a checkout.
- **Version:** read at runtime from the nearest `package.json`, so `packages/groundcontrol/package.json` sets the version users see.
- **Licences:** `dist/THIRD_PARTY_LICENSES.md` lists every package rolldown bundled plus the dashboard's production dependencies (`packages/web` `dependencies`, transitively), each with its LICENSE/NOTICE text.
- **Tray app licences:** `packages/tray/scripts/third-party-licenses.mjs` (`pnpm --filter @groundcontrol/tray run third-party-licenses`) writes `packages/tray/src-tauri/THIRD_PARTY_LICENSES.md` from `cargo metadata`: every crate compiled into the macOS app, with its licence files, and a source-code pointer for the MPL-2.0 ones. It's gitignored and bundled into the `.app` as a resource with the repo's `LICENSE`. The tray's `dev`/`build` scripts and the CI and release workflows generate it first; `cargo check` and `tauri build` fail if it's missing.
- **Not minified:** this keeps stack traces readable. The tarball is about 0.7 MB.

Try it locally:

```sh
pnpm release:pack                          # build everything → out/selucus-groundcontrol-X.Y.Z.tgz
packaging/smoke.sh out/selucus-groundcontrol-*.tgz # install into a temp prefix, run gctl --version and the MCP server
tar -tzf out/selucus-groundcontrol-*.tgz           # what ships
```

For a full end-to-end check without touching your own install, install the tarball into a temp prefix with an isolated config. Use the same environment variables as `scripts/sandbox.sh` (`GROUNDCONTROL_CONFIG_DIR`, `GROUNDCONTROL_STATE_DIR`, `GROUNDCONTROL_SERVICE=pidfile`, `GROUNDCONTROL_API_PORT`, `GROUNDCONTROL_CADDY_ADMIN`). Use a `config.yaml` with other ports and `https: false`. Keep `/opt/homebrew/bin` off `PATH` so your own `gctl` isn't picked up. Then run `gctl setup --yes`, `gctl doctor`, start a project and `gctl core stop --all`.

## One-time setup

1. **npm:** create an npm account with 2FA, then an **automation** token (or a granular token with publish rights to `@selucus/groundcontrol`). Add it as the `NPM_TOKEN` repository secret. The package is scoped (`@selucus/…`) because npm rejects the unscoped `groundcontrol` as too close to `ground-control`.
2. **Make the repository public** before the first publish. `npm publish --provenance` needs a public repo, and the Homebrew formula's homepage and the npm package page link to it. Check Settings → General → Danger Zone → Change visibility, then confirm the README, SECURITY.md and issue templates are ready.
3. **Actions variable:** set `PUBLISH_NPM` = `true` (Settings → Secrets and variables → Actions → Variables) to enable the `npm-publish` job. While it's unset, a tag only builds and drafts the GitHub Release. The job runs in the `npm` environment, so you can add required reviewers there for a manual gate.
4. **Homebrew tap:** create the public repo `Selucus/homebrew-tap` with `Formula/groundcontrol.rb` copied from `packaging/homebrew/groundcontrol.rb`, after the first npm publish (see step 8).
5. **MCP Registry (optional):** set `PUBLISH_MCP_REGISTRY` = `true` as well to enable the `mcp-registry` job. It needs no secret: it logs in with GitHub OIDC, which grants the `io.github.Selucus/*` namespace.
6. **Tray signing (optional):** see the `APPLE_*` secrets at the top of `.github/workflows/release.yml`.

## Release checklist

1. **Start from a green `main`.** CI passes. CI also packs the npm package and smoke-tests it.
2. **Bump the version everywhere:**
   ```sh
   pnpm release:version 0.2.0
   ```
   This sets every `package.json` (root and `packages/*`), `packages/tray/src-tauri/Cargo.toml`, its `Cargo.lock` entry, `tauri.conf.json`, both versions in `server.json`, and the Homebrew formula's `url`. It resets the formula's `sha256` to zeros. `pnpm release:version --check 0.2.0` verifies them, and the release workflow runs it too.
3. **Changelog:** in `CHANGELOG.md`, move **Unreleased** into `## [0.2.0] - YYYY-MM-DD`. The release notes are taken from that section.
4. **Check locally:**
   ```sh
   pnpm install && pnpm -s build && pnpm -s vitest run
   pnpm release:pack && packaging/smoke.sh out/selucus-groundcontrol-0.2.0.tgz
   node packages/tray/scripts/third-party-licenses.mjs && (cd packages/tray/src-tauri && cargo check --locked)
   ```
5. **Commit and tag:**
   ```sh
   git commit -am "Release 0.2.0"
   git tag -a v0.2.0 -m "v0.2.0"
   git push origin main v0.2.0
   ```
6. **CI** (`.github/workflows/release.yml`), on the tag:
   - `test`: the full CI matrix.
   - `pack`: build, check that every version matches the tag (hard failure), `npm pack`, smoke-test, and print the tarball's **sha256** in the job summary.
   - `release`: a **draft** GitHub Release with the changelog section, the `.tgz` and `.tgz.sha256`. Versions `0.x` are marked as pre-releases.
   - `tray`: builds the universal `.dmg` and attaches it to the draft.
   - `npm-publish` (only when `PUBLISH_NPM` is `true`): publishes that exact tarball with `--provenance`. Pre-release versions such as `0.2.0-beta.1` go to the `next` dist-tag. Then it checks that the registry's tarball has the same sha256.
   - `mcp-registry` (only when `PUBLISH_MCP_REGISTRY` is also `true`): publishes `server.json` to the MCP Registry after npm has the package.
7. **Publish to npm**, if the job is disabled or you prefer to publish by hand. Download the `.tgz` from the draft release, then run:
   ```sh
   npm publish selucus-groundcontrol-0.2.0.tgz --access public
   ```
   Then check it like a new user would: `npm i -g @selucus/groundcontrol@0.2.0 && gctl --version`.
8. **Update Homebrew:**
   ```sh
   curl -sL https://registry.npmjs.org/@selucus/groundcontrol/-/groundcontrol-0.2.0.tgz | shasum -a 256
   ```
   The result must equal the sha256 from the `pack` job. Put it in `packaging/homebrew/groundcontrol.rb` (commit to `main`) and in `Formula/groundcontrol.rb` in `Selucus/homebrew-tap`. Then check it:
   ```sh
   brew update && brew install selucus/tap/groundcontrol   # or: brew upgrade groundcontrol
   brew test groundcontrol && brew audit --strict --online selucus/tap/groundcontrol
   ```
9. **Publish the GitHub Release:** review the draft (notes, `.tgz`, `.sha256`, `.dmg`) and press **Publish release**.
10. **After:** add a fresh `## [Unreleased]` heading to `CHANGELOG.md` if the move removed it.

## MCP Registry

The registry stores only metadata: [`server.json`](../server.json) at the repo root. It checks that the npm version it names has `"mcpName": "io.github.Selucus/groundcontrol"` in its published `package.json`, so publish to npm first. `pnpm release:version` keeps both versions in `server.json` in step with the package. The name is case-sensitive and must match the GitHub owner exactly (`Selucus`).

To publish by hand (if the `mcp-registry` job is off or failed):

```sh
brew install mcp-publisher            # or download it from github.com/modelcontextprotocol/registry/releases
mcp-publisher validate                # optional: checks server.json against the registry
mcp-publisher login github            # device-code login as the Selucus GitHub account
mcp-publisher publish                 # reads ./server.json
```

Check it: `curl -s "https://registry.modelcontextprotocol.io/v0/servers?search=io.github.Selucus/groundcontrol"`. A version can't be published twice. To fix a mistake, release a new version.

## If something goes wrong

- **The tag check failed:** run `pnpm release:version X.Y.Z`, commit, then move the tag: `git tag -fa vX.Y.Z && git push -f origin vX.Y.Z`. Delete the failed draft release first.
- **A bad version reached npm:** you can't republish a version. Run `npm deprecate @selucus/groundcontrol@X.Y.Z "reason"` and release X.Y.Z+1. `npm unpublish` only works within 72 hours and blocks that version number for good.
- **Homebrew install fails building better-sqlite3:** its prebuilt binaries follow Node's ABI. A new Node major sometimes comes out before better-sqlite3 supports it. Bump `better-sqlite3` in `packages/core` and `packages/groundcontrol` together.
