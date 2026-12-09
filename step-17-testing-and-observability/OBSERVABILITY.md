# Observability: where to look when something breaks

Step 17 of `learn-mcp-step-17`. The server writes **structured logs** (Workers
Logs) and **traces** (Workers traces, OpenTelemetry-shaped), and Cloudflare
keeps **metrics** for it. All three are in the Cloudflare dashboard of the
account the Worker runs on: **Workers & Pages > learn-mcp-step-17 >
Observability**. Both logs and traces are kept 7 days and are sampled at 100%
(`wrangler.jsonc`, `observability`), because this server is quiet; lower
`head_sampling_rate` when it gets busy, since stored logs and traces count
toward Cloudflare's observability pricing.

Not the MCP Logging feature (`notifications/message`): the 2026-07-28 spec
deprecated it. Logs go to Cloudflare, never to the client.

## The log lines

Every line is one JSON object, **company first** (`tenantLog` in
`src/tenant.ts`), so a search can always be narrowed to one company:

| `event` | When | Fields after `org_id`, `user_id`, `request_id`, `tier` |
| --- | --- | --- |
| `mcp_request` | every `/mcp` request that passed sign-in | `method` (`tools/call`, `tools/list`, ...), `trace_id` |
| `tool_call` | every tool call, once, when it ends | `tool`, `outcome` (`ok`, `error`, `confirmation_requested`, `confirmation_declined`, `confirmation_refused`), `duration_ms`, `error_type` (only when `outcome` is `error`), `trace_id` |
| `mcp_rate_limited`, `rate_limited` | a per-person limit was hit | `retry_after_s` |
| `audit_write_failed` | the audit row (step 16) could not be written | `tool`, `error` |
| import, report, event lines | background work (steps 12 to 15) | the envelope's ids and counts |

`error_type` is a fixed word, never a message: `tool_error` (the tool refused
or found nothing, and said why to the user), `validation`,
`database_unavailable`, `tenant_placement`, `timeout`, `rate_limited` or
`internal`. **Never logged:** tool arguments, results, emails, names, tokens,
secrets, connection strings. `test/observability.test.ts` and
`test/hardening.test.ts` fail if one appears.

## The spans

Cloudflare traces the request, KV, D1, Durable Object calls and queue sends by
itself. It does not trace a Hyperdrive (Postgres) connection or a Workflow
call, so the server adds those (`src/telemetry.ts`, `withSpan`):

```
fetch POST /mcp                                  (Cloudflare)
└─ tools/call get_sales_summary                  src/guard.ts   gen_ai.tool.name, mcp.method.name,
   │                                                            tenant.org_id, tenant.tier, enduser.role,
   │                                                            mcp.tool.outcome, error.type
   ├─ durable_object_subrequest                  (Cloudflare)   UserState: rate limit, draft
   └─ db.transaction                             src/db.ts      db.system.name, db.transaction.read_only
      └─ db.connect                              src/db.ts      the wait for a Hyperdrive connection
```

Others: `queue.send order-imports` and `queue.process <queue>` (with
`messaging.*` attributes), `workflow.create`, `workflow.status`,
`workflow.send_event`, `workflow.terminate` (with `workflow.run_id`).

## Where to look, by symptom

| The client reports ... | Look at | What it tells you |
| --- | --- | --- |
| "The tool said it failed" | Logs: `event = "tool_call" AND outcome = "error"`, then group by `tool` and `error_type` | Which tool, how often, and whether it is the tool refusing (`tool_error`) or the server breaking (`database_unavailable`, `internal`) |
| "It said done, but nothing was saved" | Logs: the `tool_call` line's `trace_id`, then that trace | Whether `db.transaction` ran, and whether its status is error (rolled back) |
| "It's slow" | Traces: filter `gen_ai.tool.name`, sort by duration | Is the time in `db.connect` (Neon branch asleep, Hyperdrive pool cold: see book lesson 19.17), in the queries, or in a Durable Object call? |
| "Who did this?" | The audit log (`list_audit_log`, admins) or Logs filtered by `org_id` and `tool` | Who, which tool, when, which AI app (step 16) |
| "My import never finished" | Logs: the import's events by `org_id`; the `queue.process order-imports` spans; the queue's metrics (backlog, retries, dead-letter queue) | Was it refused (the person lost the right), retried, or sent to the dead-letter queue? |
| "The report is stuck" | `workflow.status` spans with its `workflow.run_id`; Workers & Pages > Workflows > learn-mcp-step-17-sales-report | Which step the run is on, and whether it waits for an approval |
| "It worked yesterday" | Metrics: requests, errors and CPU time per deployment version | Whether errors started with a new version (then roll back) |

## Metrics

Workers & Pages > learn-mcp-step-17 > **Metrics**: requests, errors, CPU
time and wall time, per version. A jump in errors right after a deploy points
at the deploy. Queues, D1, KV and Hyperdrive have their own metrics pages.

## Trying it

```powershell
npx wrangler tail learn-mcp-step-17 --format json
```

shows the same log lines live while you call a tool from Claude or ChatGPT.
For a whole trace, open Observability > Traces and pick a request to `/mcp`.
