---
name: mastra-deploy
description: Deploy the trip-planner Mastra app to Mastra Platform production, from a laptop or from CI. Use when asked to deploy, redeploy, ship, push to prod, check or fix a failed deploy, or change production env vars.
---

# Deploy trip-planner

Project `trip-planner` — IDs live in `.mastra-project.json` (passed via `--config`, which the CLI picks up by default).

- Studio: https://trip-planner.studio.mastra.cloud
- Server: https://trip-planner.server.mastra.cloud

Auth is `MASTRA_PLATFORM_ACCESS_TOKEN`. Locally it comes from `.env`, which the CLI loads itself — the permission layer blocks reading `.env`, so never try; just run the command. In CI it is the repo secret of the same name.

## From a laptop

```bash
npm run typecheck && npx vitest run     # never deploy a red tree
npx mastra build                        # writes .mastra/output
npx mastra deploy --skip-build -y       # ships exactly that bundle
```

`--skip-build` is the point: without it `deploy` rebuilds and you ship a bundle you never tested. `-y` is required from an agent shell, otherwise it blocks on an interactive confirm.

Success ends with `Deploy succeeded` plus a healthcheck line and the two URLs. Report the URLs and the healthcheck result, not just "deployed".

## From CI (the normal path)

Push to `main` → `.github/workflows/ci.yml` runs typecheck, tests, build, then the `Deploy to production` step. That step is gated on `github.event_name == 'push' && github.ref == 'refs/heads/main'`, so PRs never deploy. Nothing manual.

A deploy step that fails in **~0 seconds** means `MASTRA_PLATFORM_ACCESS_TOKEN` is missing or empty as a repo secret (Settings → Secrets and variables → Actions). Add it, then re-run the job — there is no code fix.

## When something fails

```bash
npx mastra env deploys          # deploy history and status
npx mastra env diagnosis        # why the last failed deploy failed + fixes
npx mastra env list             # environments in the project
```

## Production env vars

They live on the platform, not in the repo. After changing them:

```bash
npx mastra env vars set         # mark each var as secret or config
npx mastra env restart          # so a running service picks them up now
```

`npx mastra env vars pull` pulls prod vars into a local file — never commit it.

## Do not

- commit `.env`, or paste a token into the transcript
- run `npx mastra deploy` without `-y` from an agent (hangs on the prompt)
- treat a green local build as proof prod is fine — check the healthcheck line
