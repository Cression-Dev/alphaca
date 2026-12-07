# Alphaca Slack proposal actions

Cloudflare Worker draft for project proposal notifications with Slack buttons. It posts to the project-specific incoming webhook, verifies Slack interaction signatures, records each proposal in D1, and supports review requests, PR merge, and configured rollback workflow dispatch.

## Project map

| Worker key | Slack destination secret | GitHub repository |
| --- | --- | --- |
| `lawyer` | `SLACK_WEBHOOK_LAWYER` | `Cression-Dev/korea-lawyer` |
| `lawmain` | `SLACK_WEBHOOK_LAWMAIN` | `Cression-Dev/lawmain` |
| `face` | `SLACK_WEBHOOK_FACE` | `Cression-Dev/faceToface` |

Webhook values are intentionally not included in this package.

## Actions

- **리뷰 필요** posts a review-request comment on the proposal PR. It does not merge or deploy.
- **병합 및 배포** is only shown when that project's `ENABLE_MERGE_DEPLOY_*` secret is `true`. The worker checks that the PR is still open and unchanged, requires every reported check run to have passed, then asks GitHub to squash-merge. GitHub branch protection still applies; the repository's existing deployment workflow is responsible for deployment.
- **롤백** is shown only when that project's `ROLLBACK_WORKFLOW_*` is configured. The workflow must accept `commit_sha` and `pr_number` inputs and perform a verified rollback. This worker does not invent a rollback process for repositories without one.

Every action validates Slack's signature and timestamp, checks the expected team/channel and approver user allowlist, and claims a single D1 state transition before changing GitHub. Slack values do not select a repository: each project is pinned to the repository map in `src/index.js`.

## Required configuration

Create a Cloudflare D1 database and replace `SET_AFTER_CREATING_D1` in `wrangler.jsonc`. Then apply the migration and deploy:

```sh
npm install
npx wrangler d1 create alphaca-slack-actions
npx wrangler d1 migrations apply alphaca-slack-actions --remote
npx wrangler deploy
```

Set the following as **Worker secrets** in Cloudflare, never in this repository or a chat message:

- `INTERNAL_NOTIFY_TOKEN`: random bearer token for trusted proposal agents.
- `SLACK_SIGNING_SECRETS`: one or more comma/newline-separated Slack app signing secrets. Configure each matching Slack app's Interactivity Request URL as `https://<worker-host>/slack/actions`.
- `SLACK_TEAM_ID`: Slack workspace ID.
- `SLACK_APPROVER_USER_IDS`: comma-separated Slack member IDs allowed to request review, merge, and rollback.
- `SLACK_CHANNEL_LAWYER`, `SLACK_CHANNEL_LAWMAIN`, `SLACK_CHANNEL_FACE`: expected channel IDs; the Worker rejects clicks from other channels.
- `SLACK_WEBHOOK_LAWYER`, `SLACK_WEBHOOK_LAWMAIN`, `SLACK_WEBHOOK_FACE`: incoming webhook URLs for their corresponding project channels.
- `SLACK_BOT_TOKEN`: Bot User OAuth token (`xoxb-`) with `files:write`; the bot must be a member of each target channel. Store it as a Worker secret. Incoming webhooks continue to post the interactive proposal message.
- `SLACK_PDF_ALLOWED_HOSTS`: comma- or whitespace-separated exact hostnames allowed for downloading proposal PDFs, for example the host serving the attachment download links. Do not include schemes, paths, or wildcards.
- `GITHUB_APP_ID`, `GITHUB_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY`: the GitHub App identity and PEM. The Worker requests short-lived installation tokens scoped to one repository and to the permissions needed for the action.
- `ENABLE_MERGE_DEPLOY_LAWYER`, `ENABLE_MERGE_DEPLOY_LAWMAIN`, `ENABLE_MERGE_DEPLOY_FACE`: set to `true` only after verifying that merging to the configured base branch runs the intended deployment workflow.
- `ROLLBACK_WORKFLOW_LAWYER` / `ROLLBACK_REF_LAWYER`, and corresponding `LAWMAIN` / `FACE` values: workflow file or ID plus ref. Only set after the workflow is configured to accept `commit_sha` and `pr_number` and has been verified.

The three GitHub repositories do not currently have a uniform deployment/rollback setup. Leave merge/deploy or rollback disabled for any project whose workflow has not been checked. Apply `0002_proposal_slack_file.sql` before deploying this version.

## Proposal notification API

`POST /v1/proposals` requires `Authorization: Bearer <INTERNAL_NOTIFY_TOKEN>` and an `Idempotency-Key` header. Example body:

```json
{
  "project": "lawmain",
  "repo": "Cression-Dev/lawmain",
  "pr_number": 123,
  "head_sha": "0123456789abcdef0123456789abcdef01234567",
  "base_branch": "main",
  "issue_url": "https://app.example.com/issue/PPIS-123",
  "pdf_url": "https://app.example.com/files/proposal.pdf",
  "preview_url": "https://app.example.com/files/proposal.png",
  "title": "기일 목록 가독성 개선",
  "summary": "모바일 기일 목록에서 날짜와 사건명을 더 쉽게 구분합니다.",
  "expected_effect": "기일 확인 오류를 줄일 수 있는지 사용성 검토로 확인합니다."
}
```

The PR URL is generated from the fixed repository map and PR number. The worker downloads the PDF only from an HTTPS host listed in `SLACK_PDF_ALLOWED_HOSTS` (exact host match, redirects rejected), verifies the PDF signature and a 20 MiB size limit, then shares it into the project channel using Slack's external upload flow. The Slack file ID is saved in D1 so retries after a later notification failure do not upload the PDF again. Duplicate idempotency keys do not post duplicate proposal messages.

## Deployment blockers to resolve

This package is code only; it has not been deployed. Deployment requires Cloudflare Wrangler authentication, Slack signing secret(s), channel IDs, the approver allowlist, and secure Worker secrets. Agents also need `SLACK_ACTIONS_URL` and `INTERNAL_NOTIFY_TOKEN` through an authorized secret-setting path before they can call the notification endpoint. Do not put these values into the agent prompt.
