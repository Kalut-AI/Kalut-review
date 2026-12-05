# Run Kalut with your own harness

For daily development, connect a compatible agent directly to Kalut. For required merge checks, the standalone supervisor runs stock headless CLIs in disposable containers. It has no bundled model CLI and no interactive passthrough. For interactive use, the MCP connection is all you need. The runner is optional and is used only in CI.

## Personal access

Enable personal OAuth on the Kalut server first. Sign in to the dashboard with your own account, then add the remote server in your preferred client. For stock Codex use this user configuration and run `codex mcp login kalut_personal`.

```toml
[mcp_servers.kalut_personal]
url = "https://kalut.example.com/mcp"
```

Approve the local callback in the browser after verifying your account and company. No project credential is needed. The one-hour grant is read-only. A client must support the server's public native OAuth registration, loopback callback, S256 PKCE and MCP resource indicator. Do not set an additional Codex `oauth_resource` when the client already supplies it.

Suggested project instructions for an interactive agent:

> Call `get_my_context` first. Use `list_my_projects` to match the repository to an authorized project. If there is no unique match, ask which project to use. Check `kalut_status` and `get_project_context` with that project ID. Retrieve relevant policies through `search_policy_knowledge`. Keep all source and diffs local. When asked for coaching, use `get_my_growth_path` for the signed-in person.

## Managed reviews

Install the supervisor from a trusted, pinned copy of this revision. Build the image before accessing the branch under review. The GitHub workflow uses separate checkout directories for those inputs. Run these commands once in a fresh trusted `Kalut-review` checkout on a Linux runner with Node.js 22.15 or newer, Git and Docker.

```sh
docker build --target headless -t kalut-headless .
export KALUT_WORKER_IMAGE="$(docker image inspect --format '{{.Id}}' kalut-headless)"
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
export KALUT_RUNNER="$PWD/bin/kalut-review.mjs"
```

In the GitHub pull request or GitLab merge request job, check out the reviewed repository with the base and head commits available. Pass the project secret and provider key through the CI secret store, then run the supervisor from that repository.

```sh
export KALUT_MCP_URL=https://kalut.example.com/mcp
export KALUT_HARNESS=codex
node "$KALUT_RUNNER" --no-comments
```

The supervisor requires `KALUT_PROJECT_SECRET`. Set `OPENAI_API_KEY` for Codex or `ANTHROPIC_API_KEY` for Claude Code. A single provider can use `MODEL_API_KEY` instead. For mixed reviews set distinct keys for every selected provider. The supervisor refuses ambiguous credentials. Never supply provider secrets in TOML. Use a dedicated runner with trusted Docker access and approved outbound network destinations. Only the selected provider credential enters each worker. Models receive review inputs through the customer's configured provider.

### Configure review roles

Copy [`.kalut/config.toml`](.kalut/config.toml) into the repository being reviewed. Commit it to the protected base branch. The supervisor reads that commit so a pull request cannot change its own review settings. When the file is absent, the supervisor reads the older `.kalut/review.toml`. It never merges the two files.

```toml
harness = "codex"

[agents.reviewer1]
model = "gpt-5.4-mini"
effort = "low"

[agents.reviewer2]
model = "gpt-5.4-mini"
effort = "medium"

[agents.reviewer3]
model = "gpt-5.4"
effort = "high"

[agents.orchestrator]
model = "gpt-5.4-mini"
effort = "medium"

[agents.judge]
model = "gpt-5.4"
effort = "high"
```

Choose either field independently. Omit `effort` to keep the role’s existing effort. For a Claude judge, set `harness = "claude"`, `model = "sonnet"` and an appropriate effort in `[agents.judge]`. Each model must be available through the chosen provider. The adapter passes effort as Codex `model_reasoning_effort` or Claude Code `--effort`. Check the chosen model’s supported levels before running CI.

The supervisor sends only the explicit role-level `model` and `effort` choices as `agent_settings` alongside merge request metadata. Upgrade Core before enabling these fields. Kalut saves the choices in `execution_plan.agents` for that review. An existing prepared plan retains its saved choices on replay. Use a new attempt key to change them. Roles without these fields keep their local settings. The orchestrator uses its selected model and effort for both grouping and comment editing. Older `[agents.orchestrator.codex]` settings still work as local defaults.

The same file accepts the following settings.

- `[mcp_servers.kalut]` supports `url` and `bearer_token_env_var`. Set `KALUT_MCP_URL` to override the URL in CI.
- Top-level `harness` selects Codex or Claude Code. `KALUT_HARNESS` overrides that default. A role’s `harness` wins over both.
- `[codex]` and `[codex.model_providers.<id>]` configure the Responses provider, including `base_url` and an `env_key` ending in `_API_KEY`. `[claude]` can set a default model. Keep credentials in CI.
- Provider-specific role settings such as `[agents.judge.codex]` override provider defaults. Direct role selections override those settings. Explicit Codex `-c` options take precedence for a fresh run.
- Set `instructions_file` under an agent to use its own prompt file from the protected commit. The runner keeps provider routes, credential names and local prompts out of the preparation arguments.

### Configure a Codex provider once

For a review-specific gateway, keep the following tables in `.kalut/config.toml` alongside the agent settings. The top-level `harness = "codex"` selects the executable. The `model_provider` value selects a named provider configured for that executable. All Codex roles inherit the provider unless they override it.

```toml
[codex]
model_provider = "company"

[codex.model_providers.company]
base_url = "https://models.example.com/v1"
env_key = "COMPANY_API_KEY"
wire_api = "responses"
```

Define the named provider here or supply it through the runner’s native Codex configuration. The runner reads the protected base commit’s `.codex/config.toml` itself and writes only the selected provider and model settings to the isolated worker. For interactive Codex, put provider routing in the user’s `~/.codex/config.toml`. See [Codex provider configuration and project restrictions](https://developers.openai.com/codex/config-advanced/). Claude Code roles use their own adapter and `ANTHROPIC_API_KEY`.

### GitHub Actions

The reusable workflow assumes the trusted repository will be named `Kalut-AI/Kalut-review`. This source checkout does not create or publish a remote. After publication, replace the placeholder with its reviewed 40-character commit SHA. The supplied reusable workflow requires the GitHub.com job workflow identity and a same-repository pull request. It does not support GitHub Enterprise Server runners without that identity. Run only on trusted branches with approved CI configuration.

```yaml
name: Kalut review
on: [pull_request]
permissions:
  contents: read
  pull-requests: write
jobs:
  review:
    uses: Kalut-AI/Kalut-review/.github/workflows/kalut-headless.yml@<reviewed-commit-sha>
    with:
      harness: codex
      kalut_mcp_url: https://kalut.example.com/mcp
    secrets:
      KALUT_PROJECT_SECRET: ${{ secrets.KALUT_PROJECT_SECRET }}
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

### Compatibility and verification

Core returns a versioned execution plan linked to the prepared merge request and commit. Every reviewer gets one role prompt, the master instructions and frozen policy. An explicit trusted `instructions_file` replaces the role prompt. The supervisor enforces parallel reviewers, grouping, judging, comment editing, schema checks and a completed receipt. Unsupported or incomplete plans fail closed. Jobs prepared before this feature retain the legacy prompt path.

Use `--no-comments` during the pilot. It still submits one structured review to Kalut. Exit codes are 0 for completion, 2 for requested changes and 1 for operational failure. Before making this a required check, pilot it on an approved repository and verify evidence quality, retries and comment updates. The runner recognizes existing comment fingerprints to avoid duplicate posts. Move any previous role settings and referenced prompt files to `.kalut/` on the protected branch and update their paths.

Run `npm test` after installing the development dependencies. With both stock CLIs on PATH, run `node tests/headless-pilot.mjs` for local synthetic provider probes. With the standalone supervisor installed and the Docker image built, run `node tests/container-pilot.mjs "$KALUT_WORKER_IMAGE"` on a dedicated Linux test runner. The Docker pilot uses a local fixture gateway and synthetic credentials.
