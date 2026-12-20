# Contributing to Ground Control

Thanks for helping. Bug reports, framework detectors and small, focused PRs are the most useful contributions. For anything bigger, please open an issue first so we can agree on the approach.

By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md). Report security problems privately, as described in [SECURITY.md](SECURITY.md), not in public issues.

## Dev setup

You need macOS or Linux, **Node 22+** (`.nvmrc` pins 24), **pnpm** (`corepack enable` picks up the version in `package.json`), and optionally [Caddy](https://caddyserver.com) to test HTTPS URLs. Rust is only needed for the tray app.

```sh
pnpm install
pnpm build                # TypeScript packages + web dashboard + the npm package bundle
pnpm -s vitest run        # unit + integration tests (they start real dev servers from fixtures/)
```

Useful while developing:

```sh
pnpm build:ts                    # just the TypeScript packages (shared, core, cli, mcp)
pnpm typecheck
pnpm vitest packages/core/test/app.test.ts   # one file, in watch mode
GROUNDCONTROL_STOP_LOOPS=50 pnpm -s vitest run     # full stop/port-free acceptance loop

scripts/sandbox.sh up            # isolated Ground Control on :7790 with a fake projects folder
eval "$(scripts/sandbox.sh env)" # point `groundcontrol` / `groundcontrol-mcp` at the sandbox
scripts/sandbox.sh down          # stop it and delete everything

pnpm --filter @groundcontrol/web dev   # dashboard with HMR; proxies /api to core on :7777
                                 # open it with ?mock=1 to use fake data, no core needed
pnpm --filter @groundcontrol/tray dev  # tray app (needs Rust; `pnpm --filter @groundcontrol/tray mock-core` fakes core)
```

**Use the sandbox, not your real install.** The sandbox gets its own config, state, API port, Caddy admin port and port range, so tests and experiments never touch the projects you actually run.

## Repo layout

```
packages/
  shared/   Zod schemas, API types and the typed HTTP client (used by every other package)
  core/     the daemon: HTTP API + WebSocket, registry (config.yaml + SQLite), scanner,
            runtime/supervisor, port detection, metrics, Caddy ProxyManager, idle/wake
    src/project/   detection: detect.ts (Node), nonnode.ts (Python, Rojo), command.ts, envfiles.ts, worktree.ts
    test/          vitest suites (unit + integration)
  cli/      the `groundcontrol` command (commander), including `setup` and `doctor`
  mcp/      `groundcontrol-mcp`, the MCP server for coding agents
  web/      React + Vite + Tailwind dashboard (src/mock = fake data for ?mock=1)
  tray/     Tauri v2 menu-bar app (Rust in src-tauri/)
  groundcontrol/  the published npm package: build.mjs bundles cli, core, mcp and web into dist/
fixtures/   fake dev servers used by tests and the sandbox (crasher, port-ignorer, child-spawner, …)
scripts/    sandbox.sh, set-version.mjs
packaging/  Homebrew formula and the npm package smoke test
docs/       architecture, status and known limitations, releasing
```

`docs/architecture.md` explains how the pieces fit together.

## Conventions

- **TypeScript, ESM, strict.** Validate data from outside (config, HTTP bodies, WebSocket messages) with the Zod schemas in `packages/shared`.
- **Comments explain *why*, not what.** Leave a comment for a non-obvious constraint, such as a platform quirk, a race, a security check or a browser behaviour. References like `§15` point to sections of the original design doc; keep them when you edit nearby code.
- **Security checks stay in the API layer** (`packages/core/src/api.ts`). Any new mutating endpoint must decide whether MCP (`sourceOf(c) === "mcp"`) may call it, and whether it needs a confirmation. Update [SECURITY.md](SECURITY.md) when this behaviour changes.
- **Don't add dependencies lightly.** Production dependencies must be MIT/ISC/BSD/Apache-2.0-compatible.
- **Tests live in `packages/<pkg>/test/*.test.ts`** and run from the root with vitest. Prefer fast unit tests (parsers, detectors, config). Integration tests that start processes should use `fixtures/` and temporary directories (`GROUNDCONTROL_CONFIG_DIR`, `GROUNDCONTROL_STATE_DIR`), and must clean up after themselves.
- **User-facing text is plain and specific.** Error messages say what went wrong and what to do next ("port 4101 belongs to Ground Control project "blog"; stop it instead").
- CLI commands that print data should support `--json`. Exit codes: 0 ok, 1 failed, 2 usage error.

## Adding a framework detector

Detection happens when the scanner finds a folder. The runtime then builds the command.

- **Node frameworks:** `detectFramework()` in `packages/core/src/project/detect.ts` maps dependencies and the chosen script to a `Framework`. `portFlags()` in `packages/core/src/project/command.ts` returns the CLI flags that pin the port (`--port N --strictPort` for Vite-based tools, `-p N` for Next). Anything else gets the port only through the `PORT` env var.
- **Non-Node projects:** `detectNonNode()` in `packages/core/src/project/nonnode.ts` returns a `DetectedApp` (command with `$PORT`, framework, package manager, install command, `source` that explains where the command came from). Add a `detectX(dir)` function next to `detectPython`/`detectRojo`, chain it into `detectNonNode`, and add any marker file to `NON_NODE_MARKERS` so the scanner looks at those folders.
- If you add a new framework name, add it to `FrameworkSchema` in `packages/shared/src/types.ts`. The dashboard may also want an icon or label for it in `packages/web`.
- Add tests: `packages/core/test/nonnode.test.ts` shows the pattern (write files into a temp dir, assert on `detectNonNode`). Cover a positive case and a "looks similar but doesn't serve anything" case.
- Mention it in README's "What gets discovered" section and in `CHANGELOG.md`.

## Pull requests

Before opening a PR:

- [ ] `pnpm -s build` and `pnpm -s vitest run` pass locally
- [ ] new behaviour has tests (or the PR says why it can't be tested)
- [ ] user-facing changes are in `CHANGELOG.md` under **Unreleased**, and README is updated if usage changed
- [ ] security-relevant changes (API auth, Host/Origin checks, MCP permissions, Caddy routes, what gets executed) are explained in the PR and reflected in `SECURITY.md`
- [ ] no unrelated reformatting; one logical change per PR

CI runs the build and tests on macOS and Linux with Node 22 and 24.

## Releases

Maintainers tag `vX.Y.Z` on `main`. `.github/workflows/release.yml` builds, tests, packs the npm package, builds the tray app, and drafts a GitHub Release from the matching `CHANGELOG.md` section. The full checklist (version bump, npm, Homebrew) is in [docs/releasing.md](docs/releasing.md).

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
