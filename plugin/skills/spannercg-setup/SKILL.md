---
name: spannercg-setup
description: >-
  Walk the user through one-time SpannerCG setup for this machine: check Node.js
  and Google Cloud credentials, connect to a shared Google Cloud Spanner
  instance, and verify live connection via `spannercg_list_repos`. Use whenever
  a SpannerCG tool reports the machine is not configured or connected, or when
  the user asks to set up, connect, or reconfigure SpannerCG.
license: MIT
---

# SpannerCG one-time setup

Guide the user through connecting this machine to their SpannerCG backend. Run the steps in order and stop if a prerequisite is missing.

## Step 1 — Check Node.js

```bash
node --version
```

SpannerCG requires Node.js `>= 22.16.0` (or `>= 24.0.0`). If the version is older or `node` is missing, tell the user to upgrade (for example with `nvm install --lts` or `brew upgrade node`) and stop until it is available.

## Step 2 — Choose the backend

Ask the user which backend they are connecting to (unless they already told you):
- **Shared Google Cloud Spanner instance** (most common for engineers — go to Step 3A).
- **Local Spanner Omni container** on this machine (no GCP project needed — go to Step 3B).

## Step 3A — Connect to a shared Google Cloud Spanner instance

1. **Check `gcloud` and Application Default Credentials (ADC):**

   ```bash
   gcloud --version >/dev/null 2>&1 && echo "GCLOUD_OK" || echo "GCLOUD_MISSING"
   gcloud auth application-default print-access-token >/dev/null 2>&1 && echo "ADC_OK" || echo "ADC_MISSING"
   ```

   Never print raw access tokens.
   - If `GCLOUD_MISSING`: point the user to https://cloud.google.com/sdk/docs/install and stop until installed.
   - If `ADC_MISSING`: explain that a browser sign-in will open, then run `gcloud auth application-default login` (or `gcloud auth application-default login --no-launch-browser` in headless/SSH sessions).

2. **Collect connection details:**
   Check the current default project so the user can confirm or override it:

   ```bash
   gcloud config get-value project 2>/dev/null
   ```

   Ask the user for:
   - **Google Cloud project ID**
   - **Spanner instance ID**
   - **Registry database name** *(leave unset by default — only needed if your platform team provisioned the SpannerCG catalog database under a custom name instead of the default `codegraph-registry`, for example when sharing an existing instance or running multiple isolated catalogs)*

   Do not guess the Spanner instance ID if the user has not provided it.

3. **Save and verify the connection:**

   ```bash
   npx -y @google-cloud/spannercg@0.1.18 connect \
     --project "<PROJECT_ID>" \
     --instance "<INSTANCE_ID>"
   ```

   By default, omit `--registry-db` — SpannerCG uses the default catalog database (`codegraph-registry`) automatically. Only append `--registry-db "<REGISTRY_DB>"` when the platform team configured a custom catalog database name on the instance.

   Passing `--project` and `--instance` runs non-interactively: it verifies read access against the Spanner registry, writes `~/.config/spannercg/config.json` (coordinates only, never credentials), and leaves your agent's plugin configuration untouched.

   - **Sandboxed agents (such as Codex):** if the sandbox blocks writing to `~/.config/spannercg/config.json`, give the user the exact command above to run once in their own terminal.
   - **Permission errors:** if `connect` reports `PERMISSION_DENIED`, tell the user to request `roles/spanner.databaseReader` on the Spanner instance from their platform team.

## Step 3B — Connect to local Spanner Omni

1. Verify a local Spanner Omni container is running (default loopback endpoint `localhost:15000`). If the user has not started one yet, share the setup command from the SpannerCG README:

   ```bash
   docker run -d --name spannercg-omni --network host --cpus=4 -v spannercg-omni:/spanner \
     us-docker.pkg.dev/spanner-omni/images/spanner-omni:2026.r4-lts.1 start-single-server
   ```

2. Save the local Omni profile:

   ```bash
   npx -y @google-cloud/spannercg@0.1.18 setup --backend omni --reconfigure
   ```

   Pass `--endpoint <host:port>` if using a port other than `localhost:15000`.

## Step 4 — Verify live reload

Call `spannercg_list_repos` now. The SpannerCG MCP server watches `~/.config/spannercg/config.json` and reloads automatically on the next tool call — **no agent restart is needed**. Report the connected repositories (or note that the instance is connected and ready for repos to be indexed).
