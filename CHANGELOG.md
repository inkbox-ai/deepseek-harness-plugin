# Changelog

## 0.2.16 (unreleased)

Require Inkbox SDK 0.7.67 for consistent SMS consent errors and model selection.

## 0.2.15 (unreleased)

- Honor the original reply address when scheduling email reminders and keep silent tasks silent. Use the selected model for each hosted turn.

## 0.2.14 (unreleased)

- Choose sender-only delivery for final email replies with `inkbox_reply_current`. The default remains reply-all.
- A direct reply to the current email counts as the final answer. Use a separate send for progress updates.
- Keep long tool turns working through context reduction and report local capacity errors.
- Retry a corrected email after a confirmed rejection. An uncertain send still suppresses automatic follow-ups.

## 0.2.13 (unreleased)

- Handle delivery feedback and iMessage reactions in isolated turns bound to the original conversation.
- Add support for scoped conversation turns in compatible hosted environments. Earlier messages are supplied separately from the live request. Isolated task replies stay on the incoming task.

## 0.2.12

- Keep every tool name visible in large Inkbox catalogs. `inkbox_remote_tools` now lists names and short descriptions, and returns the full schema and annotations when given an exact name. This prevents DeepSeek Harness from hiding tools such as `inkbox_note_create` in the middle of an oversized results page.

## 0.2.11

- Hosted agents can call `inkbox_schedule_create` directly. They are instructed to confirm reminders only after receiving a schedule ID.
- Add `INKBOX_REMOTE_TOOLS_EXCLUDE`, a comma-separated list of remote Inkbox tool names to hide. `inkbox_remote_tools` leaves listed tools out, and `inkbox_remote_call` and the contact compatibility tools refuse them. Unset or empty keeps the full catalog.
- When Inkbox refuses a model call for an account reason (`included_credits_unavailable`, `included_credits_exhausted`, `spending_limit_reached`, `model_capacity_reserved`, `customer_model_key_rejected` or `customer_credits_exhausted`), reply to the sender once with the matching message from the Inkbox SDK, saying the agent can't reply and what its owner needs to do. Previously the sender got no reply. An inbound A2A task fails with that message instead of the generic reason. The events still settle as failed, with `model_auth_failed` for a rejected key and `model_quota_exceeded` for every other reason. Other model failures still send no reply, and error text is never sent.
- Require Inkbox SDK 0.7.54.

## 0.2.10

- Handle `computer.created`, `computer.started`, `computer.stopped`, `computer.paused`, `computer.resumed`, `computer.failed` and `computer.deleted` events, delivered by a webhook subscription or as a hosted agent trigger. Each computer has its own session, keyed on `data.computer_id`, so repeat events for one computer share history and never join a contact's conversation. The turn names the event, computer ID, state and failure category under a new `computer` channel policy, and nothing is sent automatically. A computer event's turn that ends with an error is not recorded as replied, even when it produced partial text. `channelInstructions` accepts a `computer` key. Webhook subscriptions are unchanged.

## 0.2.9

- When a turn ends because the model provider refused or could not serve it, record the delivery as failed with a code (`model_quota_exceeded`, `model_auth_failed` or `model_unavailable`) instead of leaving it uncertain or completing it with a partial answer. No reply is sent for that turn, and the outcome is kept in the gateway state across restarts. Failures that cannot be classified behave as before. A reply the agent already sent for that event keeps it replied, and a reply whose send is unconfirmed keeps it uncertain. A refusal followed by a later turn of the same run that ends normally (for example, a background job's follow-up) keeps that later answer.

## 0.2.8

- Add Vault credential tools: `inkbox_credentials_list` (metadata only, works while locked), `inkbox_credentials_get_login`, `inkbox_credentials_get_api_key`, `inkbox_credentials_get_ssh_key` and `inkbox_totp_code`. Plaintext reads reject a malformed secret ID before anything else, ask for approval unless Inkbox tools are trusted, check that the credential is shared with the configured identity before and after decrypting it, and unlock with `INKBOX_DEEPSEEK_VAULT_KEY` on every read without keeping decrypted credentials cached. Login results report `has_totp` and never include the TOTP seed. When hosted by Inkbox, save the key as a Secret in the identity's Env vars tab; when self-hosted, export it where the Harness is launched or add it to the Harness `.env`.
- When an inbound A2A task's run fails or ends in an error before the agent settles the task, fail the task with a short generic reason. Tasks that are already completed, failed, canceled or waiting on the caller are left unchanged, as are tasks whose turn was cancelled or stopped by a shutdown or restart, and successful turns behave as before.
- Skills for notes, email, calls, contact rules and note access now point claimed identities at the remote Inkbox tool catalog instead of saying those capabilities are unavailable.

## 0.2.7

- Add Slack messaging, off by default. Setup enables it and connects a workspace, saving `slackEnabled` (`--enable-slack`; `--skip-slack` writes nothing, so an absent setting stays absent). Without a profile setting, `INKBOX_SLACK_ENABLED` enables it. Doctor checks the effective setting and a connected workspace, and status reports the Slack connection.
- Route incoming Slack DMs, group DMs, mentions, thread replies and messages in an engaged thread to the agent. A plain DM joins the sender's contact session; other messages keep one session per Slack conversation and thread. Unaddressed channel traffic does not start a session. Redeliveries are deduplicated by the Slack message's `data.message_id`, falling back to the event ID.
- Send the agent's reply to the source Slack conversation and thread. The connection is checked before a reply is marked submitted: a temporary read failure retries, and a changed or removed connection refuses the reply without sending it. A send whose outcome is not confirmed is kept for attention and never repeated. While Slack is disabled, saved Slack replies are held unsent.
- Each Slack message runs as its own turn, in order. Nothing, from any channel, is merged into a running Slack turn; a message for the same contact on another channel waits for its own turn. A Slack message that arrives during a turn started on another channel also waits for its own turn; otherwise those turns behave as before.
- Subscribe to `slack.session_stopped`. A native stop cancels the stopping person's running turn (before its prompt is submitted when possible), queued messages and pending prompt in that thread; a reply already being delivered is not retracted. The stop and the turns it targets are recorded first, so a redelivered stop never cancels a later turn, and the stop event itself is recorded as completed. Messages sent after a stop run as a new turn.
- A prompt from a Slack turn goes to that turn's Slack conversation, and only the person whose message started the turn can answer it; in Slack, other participants' messages run as separate turns. A Slack prompt with no running Slack turn to own it is declined without being sent. A prompt reserves its route at once, so a second prompt on the same route is refused before anything is sent. A Slack prompt accepts an answer only after its connection check passes and just before it is sent, and only from a message that arrived after that. A prompt cancelled by its request, its turn, a stop or shutdown is not sent. Elsewhere prompts go to the latest conversation and answers are handled as before, except that a Slack message waiting behind a turn started on another channel does not take over that turn's prompt.
- Add `inkbox_slack_list_connections`, `inkbox_slack_list_conversations`, `inkbox_slack_list_messages`, `inkbox_slack_search`, `inkbox_slack_send_message` and `inkbox_slack_get_action`, registered only when Slack is enabled. Arguments are validated before any approval prompt or API call.
- Wait for Slack voice-note transcripts the same way as MMS, iMessage and WhatsApp audio, keyed by the received event's `data.message_id`; the Slack subscription carries `message.transcription_finished`. A temporary connection read failure (timeout, connection error, 408, 429 or 5xx) leaves the message unadmitted and retries it after 5 seconds; other failures are final.

## 0.2.6

- Add local delivery (`INKBOX_DELIVERY_MODE=local`): the gateway opens no tunnel, registers no webhook URL, and handles signed requests passed to it by the host. Identities without a tunnel are supported in this mode.
- Handle `inbound.received` events in local delivery. Each event is written to a local queue in the state directory before it is acknowledged, and handling resumes after a restart. `agent` handlers run one untrusted-content turn per source; `script` handlers run the command in the home directory with the event on stdin (120 s limit) and pass non-empty output to the agent. A failing script runs at most 5 times (retries after 10 s, 30 s, 2 min, 10 min). An agent turn runs at most once: a failed or interrupted turn is reported, never repeated, and a failed turn on script output does not run the script again. A script run counts toward the limit before it starts, so a restart never adds a sixth run. Failures are reported with the `delivery_id` and at most 2,000 characters of error text; the report is retried with capped backoff while the gateway runs and on every start until a 2xx, a 409 (stale delivery) or any other 4xx except 408 and 429. Queued events, running scripts and turns, and script retry waits count as gateway activity; pending failure reports do not. Events are deduplicated by `delivery_id`, so a replay runs again. Script output is capped at 64 KiB and stderr at a 4 KiB tail. Before each agent turn the event is written to `~/.inkbox/inbound/events/<delivery_id>/`, so a replay gets its own directory: `body` (the decoded request body, or the script output) and `request.json` (method, query, headers and event metadata), private to the user and deleted after 7 days by a sweep at startup and hourly. The agent message is a short header saying its text reply is not delivered anywhere, with the signature status, received time, media type (parameters dropped; anything malformed shows as `unknown`), request body size and that absolute path; a UTF-8 body of up to 4 KiB is shown inline and a larger or binary body is pointed to, always under an untrusted-data label. If the files cannot be written, the body is shown inline, capped at 64 KiB, and the message says the files are unavailable. A duplicate delivery is acknowledged only after the first copy is stored. Agent turns for a source share one session keyed by the source ID, so renaming a source keeps its history. At most 100 events or 64 MiB (UTF-8) of request bodies and script output wait in the queue; beyond that a new delivery is answered with 503 and not acknowledged, so it is retried. A host that acknowledges deliveries itself checks `Gateway.inboundAdmits()` first and sets `externalAdmission`, so a delivery it already acknowledged is always queued. At most 4 scripts run at once. A turn that exceeds 30 minutes is cancelled before its failure is reported. Shutdown kills running scripts and starts no new agent turn; an interrupted script run counts toward its 5 runs. A queued event that cannot be read at startup stays on disk and is loaded again every 30 s. A malformed event is answered with 400 and not acknowledged. Other modes ignore these events.
- Require `@inkbox/sdk` 0.7.41 or later.

## 0.2.5

- Deliver incoming voice-note transcripts with a bounded wait, one message read on timeout, and original-attachment fallback.
- Register completion notifications and distinguish generated voice-note text from typed permissions.
- Route incoming WhatsApp messages and replies in their original conversation.

## 0.2.4

### Changed
- Require Inkbox SDK 0.7.39 for durable messaging and remote tool handling.
- Count pending reply deliveries separately from retained uncertain outcomes.
- Report the current package version in the CLI.

## 0.2.3

- Make managed diagnostics use a recent runtime health report instead of terminal signing-key or ordinary webhook settings. Keep standalone checks and report unavailable runtime evidence.

## 0.2.2

- Accept empty MCP continuation input requests through the pinned SDK revision.

- Keep contact and terminal-reply MCP arguments within the advertised schema while retaining durable operation identity and retry receipts.
