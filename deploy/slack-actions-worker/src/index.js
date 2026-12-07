const PROJECTS = Object.freeze({
  lawyer: {
    label: "변호사닷컴",
    repo: "Cression-Dev/korea-lawyer",
    webhook: "SLACK_WEBHOOK_LAWYER",
    channel: "SLACK_CHANNEL_LAWYER",
    mergeEnabled: "ENABLE_MERGE_DEPLOY_LAWYER",
    rollbackWorkflow: "ROLLBACK_WORKFLOW_LAWYER",
    rollbackRef: "ROLLBACK_REF_LAWYER",
  },
  lawmain: {
    label: "Lawmain",
    repo: "Cression-Dev/lawmain",
    webhook: "SLACK_WEBHOOK_LAWMAIN",
    channel: "SLACK_CHANNEL_LAWMAIN",
    mergeEnabled: "ENABLE_MERGE_DEPLOY_LAWMAIN",
    rollbackWorkflow: "ROLLBACK_WORKFLOW_LAWMAIN",
    rollbackRef: "ROLLBACK_REF_LAWMAIN",
  },
  face: {
    label: "관상",
    repo: "Cression-Dev/faceToface",
    webhook: "SLACK_WEBHOOK_FACE",
    channel: "SLACK_CHANNEL_FACE",
    mergeEnabled: "ENABLE_MERGE_DEPLOY_FACE",
    rollbackWorkflow: "ROLLBACK_WORKFLOW_FACE",
    rollbackRef: "ROLLBACK_REF_FACE",
  },
});

const GITHUB_API = "https://api.github.com";
const MAX_BODY_BYTES = 64 * 1024;
const MAX_PDF_BYTES = 20 * 1024 * 1024;
const SLACK_TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true });
    }
    if (request.method === "POST" && url.pathname === "/v1/proposals") {
      return notifyProposal(request, env);
    }
    if (request.method === "POST" && url.pathname === "/slack/actions") {
      return handleSlackAction(request, env, ctx);
    }
    return json({ error: "not_found" }, 404);
  },
};

async function notifyProposal(request, env) {
  if (!constantTimeStringEqual(
    request.headers.get("authorization") || "",
    `Bearer ${env.INTERNAL_NOTIFY_TOKEN || ""}`,
  ) || !env.INTERNAL_NOTIFY_TOKEN) {
    return json({ error: "unauthorized" }, 401);
  }

  const input = await readJson(request);
  if (!input.ok) return json({ error: "invalid_request" }, 400);
  const body = input.value;
  const project = PROJECTS[body.project];
  const requestKey = request.headers.get("idempotency-key") || "";
  if (!project || !requestKey || requestKey.length > 200) {
    return json({ error: "invalid_project_or_idempotency_key" }, 400);
  }
  if (body.repo !== project.repo || !Number.isInteger(body.pr_number) || body.pr_number < 1) {
    return json({ error: "repository_or_pr_mismatch" }, 400);
  }
  if (!isHttpsUrl(body.issue_url) || !isHttpsUrl(body.pdf_url) || !isHttpsUrl(body.preview_url)) {
    return json({ error: "https_links_required" }, 400);
  }
  const title = shortText(body.title, 180);
  const summary = shortText(body.summary, 900);
  const effect = shortText(body.expected_effect, 500);
  const headSha = shortText(body.head_sha, 64);
  const baseBranch = shortText(body.base_branch, 100);
  if (!title || !summary || !effect || !/^[0-9a-f]{40}$/i.test(headSha) || !baseBranch) {
    return json({ error: "missing_proposal_fields" }, 400);
  }
  const webhook = env[project.webhook];
  const botToken = env.SLACK_BOT_TOKEN;
  const channelId = env[project.channel];
  if (!webhook || !botToken || !channelId) return json({ error: "project_slack_not_configured" }, 503);

  const now = Math.floor(Date.now() / 1000);
  let proposal = await env.DB.prepare(
    "SELECT * FROM proposals WHERE request_key = ?1",
  ).bind(requestKey).first();

  if (proposal && proposal.status !== "notification_failed") {
    return json({ ok: true, id: proposal.id, duplicate: true }, 200);
  }
  if (!proposal) {
    const id = crypto.randomUUID();
    await env.DB.prepare(`
      INSERT INTO proposals
        (id, request_key, project, repo, pr_number, head_sha, base_branch,
         issue_url, pr_url, pdf_url, preview_url, title, summary,
         expected_effect, status, created_at, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
              'notifying', ?15, ?15)
    `).bind(
      id, requestKey, body.project, project.repo, body.pr_number, headSha,
      baseBranch, body.issue_url, `https://github.com/${project.repo}/pull/${body.pr_number}`,
      body.pdf_url, body.preview_url, title, summary, effect, now,
    ).run();
    proposal = { id, project: body.project, repo: project.repo, pr_number: body.pr_number,
      head_sha: headSha, base_branch: baseBranch, issue_url: body.issue_url,
      pr_url: `https://github.com/${project.repo}/pull/${body.pr_number}`,
      pdf_url: body.pdf_url, preview_url: body.preview_url, title, summary,
      expected_effect: effect, status: "notifying" };
  }

  try {
    if (!proposal.slack_file_id) {
      const file = await uploadProposalPdf(env, project, proposal, botToken, channelId);
      proposal.slack_file_id = file.id;
      await env.DB.prepare(
        "UPDATE proposals SET slack_file_id = ?1, updated_at = ?2 WHERE id = ?3",
      ).bind(file.id, Math.floor(Date.now() / 1000), proposal.id).run();
    }
    await postProposalToSlack(env, project, proposal, webhook);
    await env.DB.prepare(
      "UPDATE proposals SET status = 'open', updated_at = ?1 WHERE id = ?2 AND status IN ('notifying', 'notification_failed')",
    ).bind(now, proposal.id).run();
    return json({ ok: true, id: proposal.id }, 201);
  } catch {
    await env.DB.prepare(
      "UPDATE proposals SET status = 'notification_failed', updated_at = ?1 WHERE id = ?2",
    ).bind(now, proposal.id).run();
    return json({ error: "slack_delivery_failed" }, 502);
  }
}

async function uploadProposalPdf(env, project, proposal, botToken, channelId) {
  const pdfUrl = new URL(proposal.pdf_url);
  const allowedHosts = new Set((env.SLACK_PDF_ALLOWED_HOSTS || "")
    .split(/[\s,]+/).map((host) => host.trim().toLowerCase()).filter(Boolean));
  if (!allowedHosts.has(pdfUrl.hostname.toLowerCase()) || pdfUrl.username || pdfUrl.password) {
    throw new Error("proposal PDF host is not allowlisted");
  }

  const pdfResponse = await fetch(pdfUrl, { redirect: "manual" });
  if (!pdfResponse.ok || pdfResponse.status >= 300) throw new Error("proposal PDF download failed");
  const declaredLength = Number(pdfResponse.headers.get("content-length") || 0);
  if (declaredLength > MAX_PDF_BYTES) throw new Error("proposal PDF is too large");
  const bytes = await readBytesUpTo(pdfResponse, MAX_PDF_BYTES);
  if (bytes.length < 5 || bytes.length > MAX_PDF_BYTES || new TextDecoder().decode(bytes.slice(0, 5)) !== "%PDF-") {
    throw new Error("proposal PDF is invalid or too large");
  }

  const filename = `${safeFilename(proposal.title)}.pdf`;
  const uploadUrlResponse = await slackApi(botToken, "files.getUploadURLExternal", {
    filename,
    length: bytes.length,
  });
  const uploadUrl = new URL(uploadUrlResponse.upload_url);
  if (uploadUrl.protocol !== "https:" || uploadUrl.hostname !== "files.slack.com") {
    throw new Error("Slack returned an invalid upload URL");
  }
  const bytesResponse = await fetch(uploadUrl, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: bytes,
  });
  if (!bytesResponse.ok) throw new Error("Slack PDF transfer failed");

  const completion = await slackApi(botToken, "files.completeUploadExternal", {
    files: [{ id: uploadUrlResponse.file_id, title: proposal.title }],
    channel_id: channelId,
    initial_comment: `제안 PDF · ${project.label}: ${proposal.title}`,
  });
  const file = completion.files?.find((item) => item.id === uploadUrlResponse.file_id);
  if (!file?.id) throw new Error("Slack did not confirm the uploaded PDF");
  return file;
}

async function slackApi(botToken, method, params) {
  const response = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${botToken}`,
      "content-type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(params),
  });
  if (!response.ok) throw new Error(`Slack ${method} request failed`);
  const result = await response.json();
  if (!result.ok) throw new Error(`Slack ${method} rejected the request`);
  return result;
}

function safeFilename(value) {
  const cleaned = String(value).normalize("NFKC").replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 100);
  return cleaned || "proposal";
}

async function readBytesUpTo(response, maxBytes) {
  if (!response.body) throw new Error("proposal PDF response has no body");
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error("proposal PDF is too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function postProposalToSlack(env, project, proposal, webhook) {
  const blocks = [
    { type: "header", text: { type: "plain_text", text: `자동 제안 · ${project.label}`, emoji: true } },
    { type: "section", text: { type: "mrkdwn", text: `*${escapeMrkdwn(proposal.title)}*\n${escapeMrkdwn(proposal.summary)}` } },
    { type: "section", text: { type: "mrkdwn", text: `*기대효과*\n${escapeMrkdwn(proposal.expected_effect)}\n\n<${proposal.issue_url}|이슈> · <${proposal.pr_url}|PR> · <${proposal.pdf_url}|한 장 PDF>` } },
    { type: "image", image_url: proposal.preview_url, alt_text: `${proposal.title} 제안 미리보기` },
  ];
  const actions = [
    button("proposal_review_needed", proposal.id, "리뷰 필요", "primary"),
  ];
  if (env[project.mergeEnabled] === "true") {
    actions.push(button("proposal_merge_deploy", proposal.id, "병합 및 배포", "primary"));
  }
  if (env[project.rollbackWorkflow]) {
    actions.push(button("proposal_rollback", proposal.id, "롤백", "danger"));
  }
  blocks.push({ type: "actions", elements: actions });

  const response = await fetch(webhook, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: `${project.label}: ${proposal.title}`, blocks }),
  });
  if (!response.ok) throw new Error("slack delivery failed");
  const responseText = await response.text();
  if (responseText.trim() !== "ok") throw new Error("slack delivery rejected");
}

function button(actionId, proposalId, text, style) {
  return { type: "button", action_id: actionId, value: proposalId,
    text: { type: "plain_text", text, emoji: true }, style };
}

async function handleSlackAction(request, env, ctx) {
  const rawBody = await request.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) return new Response("too large", { status: 413 });
  const signatureOk = await verifySlackSignature(request.headers, rawBody, env.SLACK_SIGNING_SECRETS || "");
  if (!signatureOk) return new Response("unauthorized", { status: 401 });

  const encodedPayload = new URLSearchParams(rawBody).get("payload");
  if (!encodedPayload) return new Response("missing payload", { status: 400 });
  let payload;
  try { payload = JSON.parse(encodedPayload); } catch { return new Response("invalid payload", { status: 400 }); }
  if (payload.type !== "block_actions" || !Array.isArray(payload.actions) || payload.actions.length !== 1) {
    return new Response("ignored", { status: 200 });
  }
  const action = payload.actions[0];
  const actionNames = {
    proposal_review_needed: "review",
    proposal_merge_deploy: "merge",
    proposal_rollback: "rollback",
  };
  const kind = actionNames[action.action_id];
  const proposalId = action.value;
  if (!kind || !/^[0-9a-f-]{36}$/i.test(proposalId || "")) return new Response("ignored", { status: 200 });

  const proposal = await env.DB.prepare("SELECT * FROM proposals WHERE id = ?1").bind(proposalId).first();
  if (!proposal) return new Response("unknown proposal", { status: 404 });
  const project = PROJECTS[proposal.project];
  if (!project || proposal.repo !== project.repo) return new Response("invalid proposal", { status: 400 });
  if (payload.team?.id !== env.SLACK_TEAM_ID || payload.channel?.id !== env[project.channel]) {
    return await slackEphemeral(payload.response_url, "이 프로젝트에 지정된 채널에서만 처리할 수 있습니다.");
  }
  const allowedUsers = new Set((env.SLACK_APPROVER_USER_IDS || "").split(/[\s,]+/).filter(Boolean));
  if (!allowedUsers.size || !allowedUsers.has(payload.user?.id || "")) {
    return await slackEphemeral(payload.response_url, "이 작업을 실행할 권한이 없습니다.");
  }

  const responseUrl = safeResponseURL(payload.response_url);
  ctx.waitUntil(processAction(env, proposal, project, kind, payload.user.id, responseUrl));
  return json({ text: "요청을 확인했습니다. 처리 중입니다." });
}

async function processAction(env, proposal, project, kind, actorId, responseUrl) {
  const now = Math.floor(Date.now() / 1000);
  const startStatuses = {
    review: ["open"],
    merge: ["open", "review_requested"],
    rollback: ["merged"],
  };
  const lockStatus = `${kind}_processing`;
  const allowed = startStatuses[kind];
  const placeholders = allowed.map((_, index) => `?${index + 3}`).join(",");
  const result = await env.DB.prepare(
    `UPDATE proposals SET status = ?1, last_actor_id = ?2, updated_at = ?3 WHERE id = ?4 AND status IN (${placeholders})`,
  ).bind(lockStatus, actorId, now, proposal.id, ...allowed).run();
  const actionRecordId = crypto.randomUUID();
  await env.DB.prepare(`
    INSERT INTO proposal_actions (id, proposal_id, action, actor_id, status, created_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
  `).bind(actionRecordId, proposal.id, kind, actorId, result.meta?.changes === 1 ? "processing" : "rejected", now).run();

  if (result.meta?.changes !== 1) {
    await updateSlackResponse(responseUrl, "이 제안은 이미 처리 중이거나 현재 상태에서 이 작업을 할 수 없습니다.");
    return;
  }

  try {
    let detail;
    if (kind === "review") detail = await requestReview(env, proposal, actorId);
    else if (kind === "merge") detail = await mergeAndDeploy(env, project, proposal);
    else detail = await requestRollback(env, project, proposal);

    const finalStatus = kind === "review" ? "review_requested" : kind === "merge" ? "merged" : "rollback_requested";
    const mergeSha = detail.mergeSha || proposal.merge_sha || null;
    await env.DB.prepare(
      "UPDATE proposals SET status = ?1, merge_sha = ?2, updated_at = ?3 WHERE id = ?4 AND status = ?5",
    ).bind(finalStatus, mergeSha, Math.floor(Date.now() / 1000), proposal.id, lockStatus).run();
    await env.DB.prepare(
      "UPDATE proposal_actions SET status = 'succeeded', detail_code = ?1 WHERE id = ?2",
    ).bind(detail.code, actionRecordId).run();
    await updateSlackResponse(responseUrl, detail.message);
  } catch (error) {
    await env.DB.prepare(
      "UPDATE proposals SET status = ?1, updated_at = ?2 WHERE id = ?3 AND status = ?4",
    ).bind(proposal.status, Math.floor(Date.now() / 1000), proposal.id, lockStatus).run();
    await env.DB.prepare(
      "UPDATE proposal_actions SET status = 'failed', detail_code = ?1 WHERE id = ?2",
    ).bind(error?.code || "action_failed", actionRecordId).run();
    await updateSlackResponse(responseUrl, safeActionMessage(error));
  }
}

async function requestReview(env, proposal, actorId) {
  const token = await installationToken(env, proposal.repo, { issues: "write", pull_requests: "read" });
  const body = `Slack에서 리뷰가 요청되었습니다.\n\n요청자 Slack ID: ${actorId}\n제안 이슈: ${proposal.issue_url}`;
  await githubJson(token, `/repos/${proposal.repo}/issues/${proposal.pr_number}/comments`, "POST", { body });
  return { code: "review_requested", message: "리뷰 요청을 PR에 기록했습니다. 병합이나 배포는 실행하지 않았습니다." };
}

async function mergeAndDeploy(env, project, proposal) {
  if (env[project.mergeEnabled] !== "true") throw actionError("deploy_not_configured", "이 프로젝트에는 병합 후 배포가 설정되어 있지 않습니다.");
  const token = await installationToken(env, proposal.repo, { contents: "write", pull_requests: "write", checks: "read" });
  const pr = await githubJson(token, `/repos/${proposal.repo}/pulls/${proposal.pr_number}`);
  if (pr.state !== "open" || pr.head?.sha !== proposal.head_sha || pr.base?.ref !== proposal.base_branch) {
    throw actionError("pull_request_changed", "PR이 닫혔거나 제안 이후 변경되어 새 검토가 필요합니다.");
  }
  const checks = await githubJson(token, `/repos/${proposal.repo}/commits/${proposal.head_sha}/check-runs?per_page=100`);
  const runs = checks.check_runs || [];
  if (!runs.length || runs.some((run) => run.status !== "completed" || !["success", "neutral", "skipped"].includes(run.conclusion))) {
    throw actionError("checks_not_green", "필수 CI 확인이 끝나지 않았거나 실패했습니다. PR을 병합하지 않았습니다.");
  }
  const merged = await githubJson(token, `/repos/${proposal.repo}/pulls/${proposal.pr_number}/merge`, "PUT", {
    sha: proposal.head_sha,
    merge_method: "squash",
  });
  if (!merged.merged) throw actionError("merge_rejected", "GitHub가 PR 병합을 거부했습니다.");
  return {
    code: "merged",
    mergeSha: merged.sha,
    message: `PR을 병합했습니다. 저장소 배포 워크플로가 시작됩니다.\n<${proposal.pr_url}|PR 열기> · <https://github.com/${proposal.repo}/actions|배포 상태 확인>`,
  };
}

async function requestRollback(env, project, proposal) {
  const workflow = env[project.rollbackWorkflow];
  const ref = env[project.rollbackRef];
  if (!workflow || !ref || !proposal.merge_sha) {
    throw actionError("rollback_not_configured", "이 저장소의 롤백 워크플로가 설정되지 않았습니다.");
  }
  const token = await installationToken(env, proposal.repo, { actions: "write", contents: "read" });
  await githubJson(token,
    `/repos/${proposal.repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
    "POST", { ref, inputs: { commit_sha: proposal.merge_sha, pr_number: String(proposal.pr_number) } },
  );
  return {
    code: "rollback_dispatched",
    message: `롤백 워크플로를 시작했습니다. 완료 여부는 GitHub Actions에서 확인하세요.\n<https://github.com/${proposal.repo}/actions|Actions 열기>`,
  };
}

async function installationToken(env, repo, permissions) {
  if (!env.GITHUB_APP_ID || !env.GITHUB_INSTALLATION_ID || !env.GITHUB_APP_PRIVATE_KEY) {
    throw actionError("github_app_not_configured", "GitHub App 실행 설정이 없습니다.");
  }
  const jwt = await createAppJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);
  const repositoryName = repo.split("/")[1];
  const response = await fetch(`${GITHUB_API}/app/installations/${encodeURIComponent(env.GITHUB_INSTALLATION_ID)}/access_tokens`, {
    method: "POST",
    headers: githubHeaders(jwt),
    body: JSON.stringify({ repositories: [repositoryName], permissions }),
  });
  if (!response.ok) throw actionError("installation_token_failed", `GitHub App 토큰 발급 실패 (${response.status}).`);
  return (await response.json()).token;
}

async function createAppJwt(appId, pem) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) => base64url(new TextEncoder().encode(JSON.stringify(value)));
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: now - 30, exp: now + 540, iss: appId })}`;
  const der = pemToPkcs8(pem);
  const key = await crypto.subtle.importKey(
    "pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${base64url(new Uint8Array(signature))}`;
}

async function githubJson(token, path, method = "GET", body = undefined) {
  const response = await fetch(`${GITHUB_API}${path}`, {
    method,
    headers: { ...githubHeaders(token), ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw actionError("github_api_failed", `GitHub 요청 실패 (${response.status}).`);
  if (response.status === 204) return {};
  return response.json();
}

function githubHeaders(token) {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "Alphaca-Slack-Actions",
  };
}

async function verifySlackSignature(headers, rawBody, rawSecrets) {
  const timestamp = headers.get("x-slack-request-timestamp") || "";
  const signature = headers.get("x-slack-signature") || "";
  const seconds = Number(timestamp);
  if (!Number.isInteger(seconds) || Math.abs(Date.now() / 1000 - seconds) > SLACK_TIMESTAMP_TOLERANCE_SECONDS) return false;
  if (!/^v0=[0-9a-f]{64}$/i.test(signature)) return false;
  const secrets = rawSecrets.split(/[\n,]+/).map((value) => value.trim()).filter(Boolean);
  if (!secrets.length) return false;
  const message = new TextEncoder().encode(`v0:${timestamp}:${rawBody}`);
  for (const secret of secrets) {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
    if (constantTimeBytesEqual(hex(digest), signature.slice(3).toLowerCase())) return true;
  }
  return false;
}

async function slackEphemeral(responseUrl, text) {
  const url = safeResponseURL(responseUrl);
  if (url) await updateSlackResponse(url, text, false);
  return json({ text });
}

function safeResponseURL(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "hooks.slack.com" && url.pathname.startsWith("/actions/") ? url.toString() : null;
  } catch { return null; }
}

async function updateSlackResponse(responseUrl, text, replaceOriginal = true) {
  if (!responseUrl) return;
  await fetch(responseUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ replace_original: replaceOriginal, response_type: "ephemeral", text }),
  }).catch(() => {});
}

function safeActionMessage(error) {
  if (error?.code === "checks_not_green") return error.message;
  if (error?.code === "pull_request_changed") return error.message;
  if (error?.code === "rollback_not_configured") return error.message;
  if (error?.code === "deploy_not_configured") return error.message;
  return "작업을 완료하지 못했습니다. PR/배포 상태를 확인한 뒤 다시 시도하세요.";
}

function actionError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function readJson(request) {
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return { ok: false };
  try { return { ok: true, value: JSON.parse(raw) }; } catch { return { ok: false }; }
}

function shortText(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function isHttpsUrl(value) {
  try { return new URL(value).protocol === "https:"; } catch { return false; }
}

function escapeMrkdwn(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function constantTimeStringEqual(a, b) {
  return constantTimeBytesEqual(a, b);
}

function constantTimeBytesEqual(a, b) {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) diff |= (left[i] || 0) ^ (right[i] || 0);
  return diff === 0;
}

function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

function hex(bytes) {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function pemToPkcs8(pem) {
  const normalized = pem.replaceAll("\\n", "\n").trim();
  const match = normalized.match(/-----BEGIN ([A-Z ]+)-----([\s\S]+?)-----END \1-----/);
  if (!match) throw actionError("invalid_private_key", "GitHub App PEM 형식이 올바르지 않습니다.");
  const der = Uint8Array.from(atob(match[2].replace(/\s+/g, "")), (char) => char.charCodeAt(0));
  if (match[1] === "PRIVATE KEY") return der;
  if (match[1] !== "RSA PRIVATE KEY") throw actionError("unsupported_private_key", "RSA GitHub App private key가 필요합니다.");
  const algorithm = Uint8Array.from([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]);
  const version = Uint8Array.from([0x02, 0x01, 0x00]);
  const privateKey = derElement(0x04, der);
  return derElement(0x30, concat(version, algorithm, privateKey));
}

function derElement(tag, value) {
  return concat(Uint8Array.from([tag]), derLength(value.length), value);
}

function derLength(length) {
  if (length < 128) return Uint8Array.from([length]);
  const bytes = [];
  let remaining = length;
  while (remaining > 0) { bytes.unshift(remaining & 0xff); remaining >>>= 8; }
  return Uint8Array.from([0x80 | bytes.length, ...bytes]);
}

function concat(...arrays) {
  const output = new Uint8Array(arrays.reduce((size, item) => size + item.length, 0));
  let offset = 0;
  for (const item of arrays) { output.set(item, offset); offset += item.length; }
  return output;
}
