# Local Management API / 本地接口

Implementation: [src/managerServer.js](../src/managerServer.js).
Machine-readable reference: [OpenAPI read-only subset](openapi.json).
Safer metadata-only client: [Agent Skill status script](../.agents/skills/codex-chat-bridge-manager/scripts/status.mjs).

## Connection and trust boundary

Source default: `http://127.0.0.1:3210`. Desktop default: `http://127.0.0.1:3211`.
Source `MANAGER_PORT` may override the port. Confirm the intended installation;
do not silently try another one. The server must already be running.

There is no login, bearer token or API key for the management server. Any trusted
local client with access can administer it. Loopback Host checks and cross-origin
write rejection are not authentication. Do not expose it over a public address,
reverse proxy or tunnel; this document does not make it a public API.

Raw responses can include app IDs, local paths, logs, user/chat identifiers,
authorization metadata and history even where app secrets are masked. Fetch only
what the user needs and avoid exporting responses into public issues or reports.
The status helper projects a much smaller metadata-only view.

## Documented read-only subset

| Method | Path | Query | Successful JSON envelope |
| --- | --- | --- | --- |
| GET | `/api/system/status` | None | `system`, `codex`, `services` |
| GET | `/api/bots` | None | `bots` |
| GET | `/api/sessions` | Required `botId` | `sessions` |
| GET | `/api/skills` | Optional `botId` | `skills`, `replySkillDefault` |

```sh
curl --fail --max-time 5 http://127.0.0.1:3210/api/system/status
curl --fail --max-time 5 "http://127.0.0.1:3210/api/sessions?botId=BOT_ID"
```

Replace BOT_ID with an actual bot ID and URL-encode query values. Session listing
returns full stored records, including history; use the helper's `sessions`
resource to keep conversation text out of output. An empty list is valid.
System status may initiate the existing bounded local Codex version/login-status
check. It does not submit a model prompt. `codex.state=ready` is not proof of
model endpoint reachability. No server is started by these reads.

The subset is intentionally not the entire admin API. It has no prompt-submission
operation, OAuth discovery document or MCP endpoint. `llms.txt`, OpenAPI and the
Skill are repository files, not new routes served by the local dashboard.

## Other implemented routes: use only for an explicit task

| Method and path | Effect or sensitivity |
| --- | --- |
| GET `/api/overview` | Broader overview with paths, recent logs and tool/auth metadata |
| GET `/api/session?botId=...&sessionKey=...` | One full private conversation record |
| POST `/api/codex/status` | Refresh local CLI version/login diagnostics, not a model run |
| POST `/api/bots/{botId}/service` | `{"action":"start"}`, `stop` or `restart`; affects a bot |
| POST `/api/services` | `startAll`, `stopAll` or `restartAll`; affects all bots |
| POST `/api/session/compress` | `botId` and `sessionKey`; archives thread context and writes a summary |
| POST `/api/bindings` | Starts an interactive platform binding flow |
| POST `/api/maintenance` | Checks/updates tools or skills; inspect supported actions in source |

Confirm the target bot and action. Omitted service actions default to start, so
always send an explicit action. Inspect queue counts and wait for active/pending
work to finish before disruptive actions. The server also rejects busy operations;
do not bypass that check, kill processes or retry writes indefinitely. Binding,
authorization and maintenance have their own cancellation and concurrency rules.
Use the UI for credential entry and interactive QR authorization.

## Errors and client behavior

Successful listed reads return HTTP 200 with JSON. Handler errors return
`{"error":"..."}`; many validation/not-found errors currently use 500, not a
uniform 400/404 contract. Untrusted Host and cross-origin writes return 403;
oversized JSON write bodies return 413. Unknown routes may return plain-text 404.
Inspect HTTP status and shape rather than assuming every body is success JSON.

Use bounded requests, reject redirects and never log credential-bearing URLs or
raw error bodies. A network/read error is not evidence that a model task failed.
The provided helper never starts the server or retries against another profile.

本接口只用于本机受信任环境，不应为 SEO 或远程 agent 调用而公网部署。
压缩、配置、授权、重启和更新是有副作用的操作，必须与用户当前任务一致。
