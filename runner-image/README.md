# Run Kalut from a preinstalled GitHub Actions image

Use this option when you manage a private Linux runner pool and want each job to start with Kalut already installed. For GitHub-hosted runners use the [bundled workflow](../examples/github-actions.yml).

The image contains GitHub Actions runner 2.338.2, Git, Node.js 24 and the standalone Kalut Review CLI at `/usr/local/bin/kalut`. It supports the API runtime on Linux AMD64 and ARM64. Your controller loads the verified image onto a worker once, then starts a fresh container for each job. GitHub still sends the job, the checkout action and Git data. The model provider and Kalut still need network access.

## 1. Prepare the runner pool

Use a dedicated runner group restricted to trusted private repositories and approved workflows. Restrict changes to workflows and the target branch. Labels route jobs and do not enforce authorization. Any job allowed to target this group can execute code as the runner user. Never share these machines with untrusted builds.

Use disposable, isolated workers with no host mounts, persistent job volumes, privileged mode, Docker socket, or access to cloud instance credentials. Keep the runner controller and its GitHub App credentials outside the container. Forward logs to protected storage and discard the container and writable filesystem after every job, including failed jobs. For autoscaling, preload the image into the worker template or a trusted local cache.

## 2. Load the verified image once per worker

Run on the Linux worker or image builder with Docker, GitHub CLI and Bash. Use `arch=arm64` for ARM64. The archive contains a local Docker image, so you can load it without signing in to a container registry.

```bash
set -euo pipefail
version=v0.3.0
arch=amd64
repo=Kalut-AI/Kalut-review
archive="kalut-review-runner-linux-$arch.tar.gz"
image="ghcr.io/kalut-ai/kalut-review-runner:$version-$arch"

gh release download "$version" --repo "$repo" --pattern "$archive"
gh attestation verify "$archive" --repo "$repo" \
  --source-ref "refs/tags/$version" \
  --signer-workflow "$repo/.github/workflows/runner-image.yml"
docker load -i "$archive"
docker run --pull=never --rm --network=none \
  --entrypoint /usr/local/bin/kalut "$image" --version
```

Expect `0.3.0`. Keep the verified local image protected from replacement. The release also publishes the multi-platform registry tag `ghcr.io/kalut-ai/kalut-review-runner:v0.3.0`. If you have registry access, pin the digest from the release workflow summary and verify the `oci://` reference with the same attestation constraints before pulling it.

## 3. Start one runner per queued job

On a trusted controller, use a GitHub App installation token with organization **Self-hosted runners** write permission. Set `ORG` and `RUNNER_GROUP_ID` to your organization and dedicated group. This example runs on the Docker host using the verified local image from step 2. Keep the controller's token out of Docker and disable shell tracing.

```bash
set -euo pipefail
: "${ORG:?Set ORG}" "${RUNNER_GROUP_ID:?Set RUNNER_GROUP_ID}"
gh api --method POST "/orgs/$ORG/actions/runners/generate-jitconfig" \
  -f name="kalut-$(cat /proc/sys/kernel/random/uuid)" \
  -F runner_group_id="$RUNNER_GROUP_ID" \
  -f 'labels[]=self-hosted' -f 'labels[]=linux' -f 'labels[]=kalut-review' \
  -f work_folder=_work --jq .encoded_jit_config |
  docker run --rm -i --init --pull=never --cap-drop=ALL \
    --security-opt=no-new-privileges "$image"
```

GitHub's [just-in-time runner API](https://docs.github.com/en/rest/actions/self-hosted-runners#create-configuration-for-a-just-in-time-runner-for-an-organization) supplies a one-job credential on standard input. Never print or reuse it. The entrypoint rejects missing or non-ephemeral configurations. Configure your controller to create a new runner for each queued review, expire idle containers and collect failures. Running this command once serves at most one job.

## 4. Route customer reviews to the pool

Use [the preinstalled workflow example](../examples/github-preinstalled.yml) at the same release as the image. Keep `KALUT_PROJECT_SECRET` and the model provider key in GitHub Actions secrets. These are passed to the review step only. Never bake them into the image.

```yaml
with:
  distribution: preinstalled
  runner_label: kalut-review
  runtime: api
```

If the job stays queued, check the group permissions, available capacity and all three labels. If the version check fails, update the workflow pin and image together. Review GitHub's [runner software update policy](https://docs.github.com/en/actions/reference/runners/self-hosted-runners#runner-software-updates-on-self-hosted-runners) and refresh the pool before the bundled runner expires. Replace the base image and verify each new release when security updates are required.

For GitLab, install the standalone Kalut CLI on an isolated shell runner and use the [GitLab example](../examples/gitlab-ci.yml). The GitHub runner entrypoint only accepts GitHub JIT credentials.
