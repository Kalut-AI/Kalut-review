# Kalut Review

Run one governed review per GitHub pull request or GitLab merge request, even when your application builds on several operating systems. Kalut provides project policies and validates the submitted result. Your configured model provider receives the review inputs, including source changes. Never put secrets in committed files.

## Start without Docker

1. Create a project, assign a ready policy and save its one-time credential as `KALUT_PROJECT_SECRET` in CI. Add a separate `OPENAI_API_KEY` for the default provider.
2. Copy the [GitHub Actions example](examples/github-actions.yml) and replace `REVIEWED_COMMIT_SHA` with the full reviewed release commit. Select one trusted runner using `runner_label`. GitHub runs the bundled action with its embedded Node.js 24. No Kalut dependency installation is needed. The [GitLab job](examples/gitlab-ci.yml) uses an installed runner on a protected shell executor.
3. Use a trusted same-repository pull request for the first run. Check the job ID and commit SHA in the log against the Kalut dashboard. Both examples suppress comments and still submit results.

Review changes to workflow definitions before allowing access to secrets. Keep the runner outside the checkout. Never install dependencies from the proposed change in a job with credentials.

### Choose how GitHub runs Kalut

On GitHub.com, the pinned reusable workflow supports two ways to deliver Kalut. Pick one job per pull request. Each job checks out your repository, reads settings from the target commit and sends the diff to your selected provider.

- **Bundled** (default) works on Linux, macOS and Windows. GitHub fetches the action from the same revision as the workflow. Its JavaScript dependencies are included. You need Git and Bash, which are available on GitHub-hosted runners. You can omit `distribution` and keep your existing `runner_label` and `runtime`.
- **Preinstalled** runs on a dedicated Linux x86-64 or ARM64 runner. Follow the [runner image guide](runner-image/README.md) to verify and preload the image on each host, then use the [preinstalled example](examples/github-preinstalled.yml). A fresh, one-job container runs the CLI already in the image. Each job still fetches the checkout action and your Git history. It uses `runtime: api`. Runner labels route jobs, so restrict access to trusted private repositories and workflows separately.

Upgrading from an earlier version? Change the commit after `@` to the reviewed v0.7.1 revision. For the preinstalled option, deploy the matching image first and check branch protection for the new `preinstalled` job. A missing or mismatched CLI fails the job without downloading a replacement. The GitLab example continues to use the standalone CLI.

### Reading reports after a plan expires

Existing reports remain available through MCP to authorized callers. Creating a review or continuing a saved job requires an active company subscription. With an updated Kalut Core server, v0.4.1 and later check access before starting workers for new and unfinished jobs. If CI reports `plan_required`, ask the company administrator to renew in Settings → Billing. Completed reviews stay readable.

### Policy severity in v0.5.0

Upgrade the pinned action, standalone CLI or preinstalled image to v0.5.0 to use Suggestions and a shared AI decision for each policy. Older versions can submit a different level from the project setting, which Core rejects. Previously prepared reviews keep their saved instructions.

### Policy selection and review progress

When Core advertises path support, the supervisor sends up to 50 repository-relative file names from the pinned comparison. It includes both sides of a rename. If any name cannot be represented safely or the change exceeds the limit, the supervisor omits the entire list so policy selection stays broad. Pull request bodies, file contents and diffs stay out of the preparation call.

The supervisor reports reviewing, validation and submission readiness to compatible servers. The CI log shows elapsed time per role, including retries. A completed receipt remains the source of truth for the final result.

### Repository links and code changes

The project controls repository links and code previews in the Kalut dashboard. Both start off. Turning them on leaves published pull request and merge request comments unchanged. Each viewer needs their own repository access for private previews.

Starting with v0.4.0, all three runtimes check the preparation tool's input schema. When supported, the supervisor sends the exact Git merge base as `base_commit_sha` alongside the reviewed `commit_sha`. The target revision still supplies protected settings. Keep enough Git history to resolve the common ancestor. For a fork, the supervisor can also pass a credential-free `source_repository_url` on the same host. The bundled CI examples continue to restrict runs to trusted, same-repository changes.

The supervisor checks a frozen comparison base before starting workers. Git supplies the side and previous path of a changed file. Added files have `old_file: null`, renamed files identify their previous path, and deleted files refer to the base revision. Kalut Core receives structured findings and metadata only. Source text and diffs stay out of Core. Older servers and previously prepared jobs can continue without comparison metadata. Start a new review with the upgraded runner to make an exact comparison available.

### Command line

Download the [release](https://github.com/Kalut-AI/Kalut-review/releases) for your OS and CPU. Verify the asset with `gh attestation verify <file> --repo Kalut-AI/Kalut-review` and compare its SHA-256 with the published `SHA256SUMS`. Install the binary as `kalut` (Windows uses `kalut.exe`) in a trusted directory on PATH. On Linux and macOS, grant execute permission with `chmod +x kalut`. The standalone binary includes Node.js. Git is required.

Alternatively, install the verified release tarball with npm on Node.js 22.15 or newer. The npm commands `kalut` and `kalut-review` run the same supervisor.

```sh
kalut init
# Inspect .kalut/config.toml and commit it to the protected target branch.
# In a trusted checkout of that revision with the CI credential available:
kalut verify
# In a GitHub PR or GitLab MR job with full Git history and provider keys:
kalut review --runtime api --no-comments
```

`init` creates a starter file and refuses to overwrite an existing one. `verify` reads the committed configuration at HEAD (the base revision inside a PR or MR), calls only `kalut_status` and checks for a ready policy. It does not test model access. For reviews, use the protected base revision for configuration. A proposed change cannot select its own provider or prompt.

### Select a runtime

| Runtime | Required software | Source available to reviewers |
| --- | --- | --- |
| `api` | Git and Kalut Review | The Git diff, up to 4 MiB, through tool-free structured requests |
| `native` | Git, Kalut Review and the selected local CLIs on a disposable, isolated runner | The diff supplied to each CLI in a private working directory |
| `docker` | Git, Kalut Review and Docker on Linux | Diff and a read-only repository snapshot in isolated containers |

The CLI flag `--runtime` overrides `KALUT_RUNTIME`, which overrides top-level `runtime` in `.kalut/config.toml`. New configurations and the image-free GitHub workflow use `api`. Existing configurations without a runtime keep Docker when invoked directly. The Docker workflow explicitly selects `docker`. The two image-free modes ignore the machine's home Codex configuration. They never fall back to a different runtime on failure.

For API reviews, `harness = "codex"` selects OpenAI Responses or an HTTPS Responses gateway. For Anthropic Messages, use `harness = "claude"`, a full Claude API model ID under `[claude]` and `ANTHROPIC_API_KEY`. Use a model that supports the configured effort and structured outputs. Requests include the role instructions, frozen policy and stage inputs. The API mode sends no tool definitions and grants no directory access. Large or binary changes can require manual inspection.

For native CLI reviews, provision trusted binaries outside the repository. Set `KALUT_CODEX_BIN` or `KALUT_CLAUDE_BIN` to each selected executable's absolute path. Use real `.exe` files on Windows. Set `KALUT_ISOLATED_RUNNER=1` **only** on a dedicated disposable machine with no other workloads or ambient credentials. This variable acknowledges existing isolation. It does not create a sandbox. Each invocation has a fresh home, a limited environment and only its selected model credential. Codex runs read-only and Claude disables ordinary tools. Use API mode on shared machines. Never pass a project credential to a model CLI.

## Personal access

Enable personal OAuth on the Kalut server first. Sign in to the dashboard with your own account, then add the remote server in your preferred client. For stock Codex use this user configuration and run `codex mcp login kalut_personal`.

```toml
[mcp_servers.kalut_personal]
url = "https://kalut.example.com/mcp"
```

Approve the local callback in the browser after verifying your account and company. No project credential is needed. The one-hour grant is read-only. A client must support the server's public native OAuth registration, loopback callback, S256 PKCE and MCP resource indicator. Do not set an additional Codex `oauth_resource` when the client already supplies it.

Suggested project instructions for an interactive agent:

> Call `get_my_context` first. Use `list_my_projects` to match the repository to an authorized project. If there is no unique match, ask which project to use. Check `kalut_status` and `get_project_context` with that project ID. Retrieve relevant policies through `search_policy_knowledge`. Keep all source and diffs local. When asked for coaching, use `get_my_growth_path` for the signed-in person.

## Docker reviews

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
node "$KALUT_RUNNER" --runtime docker --no-comments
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

For the Docker workflow, replace the placeholder with the reviewed 40-character commit SHA from this repository. The supplied reusable workflow requires the GitHub.com job workflow identity and a same-repository pull request. It does not support GitHub Enterprise Server runners without that identity. Run only on trusted branches with approved CI configuration.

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

The judge checks coverage even when reviewers find no issues. The supervisor skips grouping when there are no candidates and skips comment editing when there are no accepted findings. For a clean review, the summary identifies a reviewed area and any reported gaps. The coverage section retains the full list.

Each supplied rule ID belongs in just one coverage entry. General limitations such as unavailable source documents use a null rule ID. The supervisor checks coverage and finding descriptors before it requests edited comments. If the verdict has a format error, the judge can correct it once using the same evidence. Candidate accounting and format errors share that single correction. A second invalid verdict stops submission.

Core returns a versioned execution plan linked to the prepared merge request and commit. Every reviewer gets one role prompt, the master instructions and frozen policy. An explicit trusted `instructions_file` replaces the role prompt. The supervisor enforces parallel reviewers, grouping, judging, comment editing, schema checks and a completed receipt. Unsupported or incomplete plans fail closed. Jobs prepared before this feature retain the legacy prompt path.

For reviews with `policy_severities`, every role receives the levels saved at preparation. A finding citing a policy inherits its project setting. With **AI decide**, the judge selects one level for all accepted findings from that policy in this review. The supervisor applies those levels before editing comments and computing the summary. High and Critical request changes. Suggestions are non-blocking advice and count separately from issues. General findings keep their own evidence-based severity.

Use `--no-comments` during the pilot. It still submits one structured review to Kalut. Exit codes are 0 for completion, 2 for requested changes and 1 for operational failure. Before making this a required check, pilot it on an approved repository and verify evidence quality, retries and comment updates. The runner recognizes existing comment fingerprints to avoid duplicate posts. Move any previous role settings and referenced prompt files to `.kalut/` on the protected branch and update their paths.

Run `npm test` after installing the development dependencies. With both stock CLIs on PATH, run `node tests/headless-pilot.mjs` for local synthetic provider probes. With the standalone supervisor installed and the Docker image built, run `node tests/container-pilot.mjs "$KALUT_WORKER_IMAGE"` on a dedicated Linux test runner. The Docker pilot uses a local fixture gateway and synthetic credentials.

### Rebuild the GitHub Action

After changing the CLI or its dependencies, run `npm ci --ignore-scripts` followed by `npm run bundle` from the repository root. Commit the regenerated `action/review.mjs` and license notices. CI checks that a clean build produces identical files and runs `node tests/container-pilot.mjs --action` before installing any dependencies.

### Agent governance (v0.7.0)

A personal MCP connection makes tools available. Install the CLI on the trusted host and run one of these commands at the repository root to give a coding client access to project guidance. Substitute the numeric ID shown in Kalut.

```sh
kalut init --project 42 --client codex
kalut init --project 42 --client claude
```

Run only the command for each client you use. Review the changes before committing. Codex uses `.codex/hooks.json` and `AGENTS.md`. Claude Code uses `.claude/settings.json` and `CLAUDE.md`. Enable the hook configuration in the client, review the commands and grant trust when prompted. In Codex, check each entry in `/hooks`. An untrusted hook cannot deliver guidance. Keep the CLI on a trusted PATH. The hook process needs a separate sign-in even when your editor is connected. For self-hosted installations set `KALUT_MCP_URL` to the trusted HTTPS endpoint ending in `/mcp` before login.

On macOS or Linux, run `kalut login`. Open the printed link on this computer and approve your account in the browser within five minutes. Login stores the credential for this endpoint in a private file in `~/.kalut-oauth` for up to one hour. Sign in again when it expires. Run `kalut logout` to remove the local credential for that endpoint. This leaves other clients and already issued tokens unaffected. Windows, CI and environments with a project credential do not load that cache. To supply an explicit personal OAuth access token use `KALUT_PERSONAL_TOKEN` in a trusted environment. It takes precedence over the local login. Never commit tokens or distribute a project secret to developers.

Choose the company default or a project override under **Knowledge base → Agent governance**. A project can inherit changes to the company default. Only installed, enabled clients receive hooks.

| Mode | Effect |
| --- | --- |
| Advisory (default) | Remind the agent to fetch guidance. Existing projects keep this behavior. |
| Automatic | Fetch guidance on prompts and subagent starts. Warn when guidance is unavailable under this known mode. |
| Required | Also deny supported tool calls when the client cannot confirm required guidance. A first tool attempt that needs new guidance can be denied for replanning. |
| Enforced | Also require a valid receipt for the exact commit in Kalut review preparation and the updated CI runner. |

For managed clients, `--minimum-mode required` sets a local floor during setup. If the hook cannot establish the mode it denies supported tool actions. The hook requests project-wide guidance, sends no prompt or file contents, and briefly caches a successful check for up to one minute. Keep command execution and all other write paths under administrative control if you require guarantees about the first edit. Disabled hooks, clients that skip events and unobserved writes cannot be detected by a receipt alone.

Use `--client cursor` or `--client generic` for instructions only. In an instruction-only client or an advisory project run the first command **before editing**. Clients that received a task ID from a hook can skip it. After committing on the same checkout, run the second command with the task ID from the initial guidance.

```sh
kalut start --project 42 --client generic
kalut handoff --project 42 --task TASK_ID
```

The task must precede the new commit. Keep the same account and working tree through handoff. Renew an expired personal token in the trusted environment. A different account cannot link your receipt. The CLI stores receipt metadata outside the checkout under `~/.kalut-governance`. Handoff binds one receipt to one commit and returns a verification plan. Run the mapped checks separately. If the guidance expires, changes or becomes incomplete, refresh guidance, review the affected work again and commit the reviewed revision before another handoff. Receipts expire an hour after issuance.

Upgrade both Core and the trusted review workflow before switching to Enforced. The runner discovers `check_guidance_receipt` and checks the actual PR or MR head, including resumed jobs. It supplies changed paths from pinned Git trees when the complete list is safe and within limits. The optional trusted CI environment setting `KALUT_REQUIRE_GUIDANCE=true` also blocks an unavailable tool or any unverified head. Protect the workflow and require its successful status for merges. Rerunning CI with a saved job also checks the current receipt and requires an active review plan. Previously completed reports remain readable through the dashboard. A skipped job cannot enforce a check. Verify the rule with both a missing and a valid receipt.

The dashboard compares observed commits in CI and counts receipt requests, linked tasks and verified tasks by client label. A verified receipt shows that guidance was issued and linked to the checked commit. It cannot attest that an agent followed the guidance, that all edits occurred after delivery, or that any test passed.

### Personal task guidance and local checks (v0.6.0)

Use `kalut login` or provide a personal OAuth access token for the Kalut MCP server in `KALUT_PERSONAL_TOKEN`. Set `KALUT_MCP_URL` in the trusted environment for self-hosted Core. The project review secret cannot sign in here. If your agent already manages OAuth, call `get_task_context` and `get_verification_plan` directly in the agent instead of copying its token.

```sh
kalut context --project 42 --area checkout --change-type fix --path src/pricing.js --json
kalut check --project 42 --area checkout --change-type fix --json
```

Set `KALUT_TRUSTED_BASE` to a full, independently verified commit ID on your protected target branch. Run from the repository root. The CLI includes changes since that commit and untracked files, dropping the entire path hint if unsafe or over 50 paths. The only outbound task inputs are project ID, area, change type, path hints, scope flag and the bundle ID on the second call. The CLI does not submit a review.

The protected base supplies `.kalut/checks.json`. Map the exact returned check ID and version to a locally installed, team-reviewed Docker image ID. Replace the placeholder with its actual immutable ID. Include only the files needed for the case. The image receives the selected working files read-only under /inputs, one JSON input on stdin per run, no network or credentials, and must write one JSON result on stdout and exit zero. The CLI compares that value with the expected output. Keep results local.

```json
{
  "project_id": 42,
  "checks": {
    "rule.12.KALUT-12-0123456789ABCDEF": {
      "version": 1,
      "image": "sha256:REPLACE_WITH_LOCAL_IMAGE_ID",
      "files": ["src/pricing.js"],
      "cases": [
        {"input": 4999, "expected": 499},
        {"input": 5000, "expected": 0},
        {"input": 5001, "expected": 0}
      ]
    }
  }
}
```

A check can be marked inapplicable in the protected catalog with `"applicable": false`. Exit 0 means all applicable checks passed, 1 a mismatch, 2 incomplete verification or no applicable checks, and 3 an operational error. A missing mapping or image, invalid output, changed input or expired context cannot pass. Checks are limited to 60 seconds each and 180 seconds overall. Independent CI still verifies the pull request. With support for explicit rule coverage, a clean report with incomplete rule evidence gets a comment.
