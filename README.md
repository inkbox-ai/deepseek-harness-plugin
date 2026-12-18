<h1>Inkbox for DeepSeek Harness</h1>

<img src="assets/deepseek_with_phone.png" alt="DeepSeek, now with a phone" width="200" align="left">

<p>
  <br><br>
  <b>Give your DeepSeek Harness agent its own Inkbox identity:</b><br>
  a mailbox, iMessage, Slack, a phone number for calls and SMS, agent-to-agent tasks, and an internet address.<br>
  Keep DeepSeek Harness reachable from anywhere without a separate plugin daemon.
</p>

<p>
  <code>Email</code> · <code>Calls</code> · <code>SMS / MMS</code> · <code>iMessage</code> · <code>Slack</code> · <code>A2A</code> · <code>Tunnel</code>
</p>

<br clear="left">

---

This is a native DeepSeek Harness bundle and CLI. It runs inside the Harness process rather than using a
second plugin daemon. Foreground mode works anywhere DeepSeek Harness runs; managed background services are
supported on Linux and macOS.

## Prerequisites

- **An installed DeepSeek Harness `0.1.1-rc.2`.** The `dsh` command must be on `PATH`. Install the currently
  supported Harness version with `npm install --global @deepseek-ai/dsh@0.1.1-rc.2`.
  Setup also installs the compatible HMR package in the Inkbox profile; existing profiles should rerun setup when upgrading.
- **A configured DeepSeek Harness.** `DEEPSEEK_API_KEY` can already be stored in the Harness home, inherited
  from the environment, or set in `~/.env`.
- **Node.js 22.19 or newer and `pnpm`.** The existing Harness uses `pnpm` to install the Inkbox bundle into
  its dedicated `inkbox` profile.
- **An Inkbox identity.** Nothing needs to be created in advance: the wizard can create one through guided
  email verification, or it can use an existing Inkbox API key.
- **Repository access.** The one-command installer downloads the plugin from GitHub.
- **Optional OpenAI API key.** This is needed only if you choose OpenAI Realtime instead of the hosted call
  agent.

## Quick Start

### Add Inkbox to an Existing DeepSeek Harness

Confirm that the supported Harness is installed and available:

```bash
dsh --version
```

Then run the Inkbox installer and setup wizard:

```bash
npx --yes --package=github:inkbox-ai/deepseek-harness-plugin#main inkbox-deepseek setup
```

The wizard installs Inkbox into a dedicated `inkbox` profile under the existing Harness home. It does not
replace the running Harness or install another copy.

### From Scratch

Install Node.js 22.19 or newer, then install `pnpm` and the supported DeepSeek Harness:

```bash
npm install --global pnpm @deepseek-ai/dsh@0.1.1-rc.2
```

Create the Harness environment file and add your DeepSeek API key:

```bash
mkdir -p ~/.dsh
read -rsp 'DeepSeek API key: ' DEEPSEEK_API_KEY
printf '\n'
export DEEPSEEK_API_KEY
(umask 077 && printf 'DEEPSEEK_API_KEY=%s\n' "$DEEPSEEK_API_KEY" > ~/.dsh/.env)
```

Verify the Harness installation and configuration:

```bash
dsh --version
dsh web
```

After the Web UI opens successfully, stop it with `Ctrl+C`, then run the Inkbox wizard in the same terminal:

```bash
npx --yes --package=github:inkbox-ai/deepseek-harness-plugin#main inkbox-deepseek setup
```

The wizard creates the `inkbox` Harness profile, installs the persistent `inkbox-deepseek` launcher, and
walks through identity and channel setup. It can also install and launch a background service.

### Verify the Inkbox Agent

When the wizard finishes, check the agent:

```bash
inkbox-deepseek doctor
inkbox-deepseek status
```

If you did not start the background service during setup, run the gateway in the foreground:

```bash
inkbox-deepseek run
```

Keep the foreground process running. The gateway opens the agent tunnel, reconciles channel subscriptions,
and routes inbound email, SMS, iMessage, calls, and A2A events into persistent DeepSeek Harness sessions.

## Hosted conversations

On compatible hosts, the plugin passes earlier messages to the model as read-only
background for a single turn. Only the current request starts a turn. A host
that cannot keep this background out of its saved session must leave this
feature disabled. Ordinary webhook delivery stays available.

An isolated agent can read and reply to the incoming agent task. It cannot
start a new task from that request. When scheduling is available on other
turns, the host saves prompt schedules so they can run after the session ends.

## Remote tools

Claimed identities discover the current Inkbox MCP catalog at the start of each native turn.
Use `inkbox_remote_tools` to list names and short descriptions. Pass `next_offset` as `offset` for the next page.
Call `inkbox_remote_tools` with the exact `name` for the full schema before executing it with `inkbox_remote_call`.
Notes, mailbox reads and forwarding, call history, and contact rules are reached this way.
Catalog changes do not require a plugin update. Native approval still applies to interactive turns;
verified incoming communication uses its own delivery context.

`inkbox_reply_current` sends a final reply to the admitted email or direct SMS and prevents a second
automatic reply. Unconfirmed sends remain uncertain instead of being sent again automatically.
See [remote tool behavior](REMOTE_TOOLS.md) for retained local capabilities and recovery details.

To hide remote tools, set `INKBOX_REMOTE_TOOLS_EXCLUDE` in the gateway's environment to a comma-separated
list of tool names. `inkbox_remote_tools` leaves them out, and `inkbox_remote_call` and the contact
compatibility tools refuse them. Unset or empty keeps the full catalog.

## Setup Wizard

`inkbox-deepseek setup` walks through the complete Inkbox configuration:

1. Verifies the installed DeepSeek Harness version and configuration, then discovers any existing `inkbox`
   profile.
2. Creates a fresh Inkbox identity through email verification, or securely accepts an existing API key.
3. Selects or creates the identity used by this Harness profile, attaches the bundled contact avatar, and
   explains the server-side reachability rules that control who can contact the agent.
4. Installs the Inkbox bundle into the existing DeepSeek Harness and creates the `inkbox` profile.
5. Offers iMessage with RCS/SMS fallback and voice calls, displays a scannable connection QR code, and can
   wait for the first iMessage before continuing.
6. Optionally enables Slack and connects a workspace (see [Slack](#slack)).
7. Optionally provisions a dedicated number for SMS and voice. New numbers display a scannable `START` QR
   code and can wait for SMS opt-in.
8. Configures either the Inkbox hosted call agent or the OpenAI Realtime API. TTS/STT mode is not offered.
9. Reuses a supplied webhook signing key or creates a new one with explicit rotation confirmation.
10. Saves the identity, credentials, channel choices, trusted Inkbox-tool behavior, and workspace in the
   `inkbox` Harness profile.
11. Offers to install or restart the managed gateway and verifies that the process and tunnel are ready.

Rerunning setup discovers the existing profile and asks before reconfiguring it. Existing avatars and channel
resources are preserved unless a setup choice explicitly changes them.

Environment-specific `INKBOX_API_KEY_*` credentials are never listed in the interactive wizard. Automated
setup can select one explicitly with `--inkbox-key-env`; otherwise non-interactive setup uses `INKBOX_API_KEY`.

## Running the Gateway

The setup wizard can install a systemd user service on Linux or a LaunchAgent on macOS. Manage it with:

```bash
inkbox-deepseek service install
inkbox-deepseek service start
inkbox-deepseek service status
inkbox-deepseek service restart
inkbox-deepseek service stop
inkbox-deepseek service uninstall
```

For foreground operation or troubleshooting:

```bash
inkbox-deepseek run
```

Do not run foreground and managed gateways for the same profile at the same time. One Inkbox tunnel has one
active gateway owner.

## CLI

| Command | Purpose |
|---|---|
| `inkbox-deepseek setup` | Install or reconfigure the runtime, identity, channels, credentials, and service. |
| `inkbox-deepseek doctor` | Check the profile, credentials, identity, channels, bundle, and service. |
| `inkbox-deepseek status` | Show gateway, process, identity, tunnel, and public-URL readiness. |
| `inkbox-deepseek status --json` | Print machine-readable readiness information. |
| `inkbox-deepseek run` | Run the `inkbox` Harness profile in the foreground. |
| `inkbox-deepseek service <action>` | Install, start, stop, restart, inspect, or uninstall the managed service. |
| `inkbox-deepseek profile` | Print the selected Harness profile name. |

## Smoke Test

Verify the installation and live gateway:

```bash
inkbox-deepseek doctor
inkbox-deepseek status
```

`doctor` should pass every required check. `status` should report the gateway as ready, the tunnel as
connected, and the process as running. Then send an email or iMessage to the identity printed by setup; if a
dedicated number was provisioned and opted in, SMS works too. The agent should reply in the originating
channel.

If the gateway is not ready, stop any duplicate foreground process and inspect it interactively:

```bash
inkbox-deepseek service stop
inkbox-deepseek run
```

## Update or Reconfigure

Rerun the installed wizard at any time:

```bash
inkbox-deepseek setup
```

To reinstall the current GitHub package and rerun setup in one command:

```bash
npx --yes --package=github:inkbox-ai/deepseek-harness-plugin#main inkbox-deepseek setup
```

## Capabilities

- **38 native tools:** identity, contacts, email sending, SMS/MMS history and sending, iMessage history,
  sending and reactions, voice calls, A2A task lifecycle operations, and Vault credentials, plus six Slack
  tools when Slack is enabled.
- **13 model-invocable skills:** channel response policy, contact resolution, calls, outreach, identity
  access, troubleshooting, credentials, notes, and authenticated webhook guidance.
- **A2A tasks:** if an inbound task's run fails before the agent completes, fails, or asks the caller, the
  task is failed with a short generic reason instead of being left in progress.
- **Always-on gateway:** signed webhook verification, durable pre-wake deduplication, contact-scoped sessions,
  cross-channel contact convergence, isolated group sessions, mid-turn steering, same-channel replies, and
  same-channel approval or question prompts.
- **Phone calls:** the wizard offers exactly two call modes: the Inkbox hosted agent or OpenAI Realtime. The
  same `inkbox_place_call` tool uses the selected mode for outbound calls, while inbound calls follow the
  matching saved identity configuration. Realtime calls can consult the main Harness agent and register
  post-call actions without a separate daemon. The Realtime model also receives `hang_up_call`, which follows
  a spoken-goodbye grace period, cancels when the caller barges in, and drains pending tool responses before
  ending the call.
- **External events:** GitHub HMAC webhooks are supported when explicitly enabled and configured.
- **Computer events:** `computer.*` lifecycle events (created, started, stopped, paused, resumed, failed,
  deleted) for the identity's computers, from a webhook subscription or a hosted agent trigger, run in one
  session per computer keyed by `computer_id`, never in a contact's session, and send nothing automatically.
  The gateway does not subscribe to these events itself.

The setup wizard trusts Inkbox tools so they run without repeated approval prompts. This applies only to the
plugin's `inkbox_*` tools; other Harness tools and actions keep their own approval behavior. Automated setup
can explicitly keep per-action prompts with `--ask-inkbox-tool-approvals`.

## Slack

Slack is off by default. Run `inkbox-deepseek setup` to enable it, select the app's provisioning workspace,
provide or renew App Configuration credentials through masked input, open the browser installation link, and
wait for the matching workspace connection. Setup is bounded and can be resumed; an unknown app-creation
outcome is never blindly repeated. For an already connected identity, set `slackEnabled: true` in the `inkbox`
settings (or run setup with `--enable-slack`) and restart; `--skip-slack` leaves the saved setting unchanged. When
the profile has no `slackEnabled` setting, `INKBOX_SLACK_ENABLED=true` enables Slack. Doctor reports whether a workspace is connected, and
`inkbox-deepseek status` shows the connection the gateway found at startup.

The six Slack tools are `inkbox_slack_list_connections`, `inkbox_slack_list_conversations`,
`inkbox_slack_list_messages`, `inkbox_slack_search`, `inkbox_slack_send_message`, and
`inkbox_slack_get_action`. Search covers retained message text, not all workspace history or files; follow
`nextCursor` even when a page is empty. Reuse the same idempotency key for a send retry and inspect unknown
actions before doing anything else.

Ordinary Slack channel traffic starts a session only when addressed; later messages in that engaged thread can
continue it. Unmentioned traffic in unrelated threads does not wake the agent. DMs and group DMs do not require
a prior session. A plain DM joins the sender's contact session; every other conversation and thread keeps its
own session. The final reply goes to the source conversation and thread, with simple Markdown links and bold
converted to Slack mrkdwn outside code. A reply whose send outcome is unconfirmed is kept for attention and
never sent again automatically; while Slack is disabled, saved Slack replies wait unsent. One Slack message
delivered under several event types runs one turn, and each Slack message is its own turn, run in order; nothing
from another channel is merged into a running Slack turn. A Slack turn's approval and question prompts go to its
Slack conversation and can be answered only by the person whose message started the turn; a Slack prompt with no
running Slack turn is declined without being sent. Elsewhere prompts go to the latest conversation and answers
work as before; a Slack message waiting behind another channel's turn does not take over that turn's prompt. A native Slack
stop cancels that person's running turn, queued messages and pending prompt in the thread; a redelivered stop
never reaches a later turn.

Slack audio follows the same wait, read, and label as other voice notes: the received event's `data.message_id`
matches the completion, results arrive on `data.event.files[].transcription`, and when Slack is enabled the
single `message.transcription_finished` subscription is the Slack webhook subscription, because Slack
completions are delivered only alongside the Slack message events. Disabled Slack messages are ignored without
a wait.

## Config Reference

The bundle reads the `inkbox` settings namespace:

```yaml
inkbox:
  enabled: true
  agentHandle: my-agent
  workspace: /absolute/path/to/workspace
  stateDir: /absolute/path/to/state
  batchWindowMs: 750
  permissionTimeoutMs: 600000
  autoApproveInkboxTools: true
  externalEvents: false
  slackEnabled: false
  voiceEnabled: true
  voiceStack: openai_realtime # or inkbox_voice_ai
  realtimeCredentialRef: INKBOX_REALTIME_API_KEY
  realtimeModel: gpt-realtime-2
  realtimeVoice: cedar
  channelInstructions:
    email: "Write clear, professional replies."
    sms: "Keep replies concise and avoid Markdown."
    imessage: "Be conversational and friendly."
    call: "Speak naturally using short sentences."
    a2a: "Act on the task and return structured results."
```

## Channel Instructions

Every inbound event receives a trusted, ephemeral policy for its current channel. The policy is injected for
that event only, so a persistent contact session can move between email, SMS, iMessage, and calls without
retaining the wrong channel's behavior. Built-in policies keep email complete and threaded, SMS concise and
plain text, iMessage conversational and free of Markdown syntax, calls natural and brief, A2A work structured, and completed-call
follow-up idempotent.

`channelInstructions` adds operator guidance after the built-in safety policy. Keys can be a channel name
(`email`, `sms`, `imessage`, `whatsapp`, `slack`, `call`, `a2a`, `computer`, or `external`) or a contact id. A contact-specific instruction
takes precedence over the current channel instruction. Blank values are ignored. The current event body is
kept in a separately labeled untrusted-content block, and each event in a mixed-channel batch receives its
own policy block.

OpenAI Realtime receives the resolved call policy dynamically in `session.update.instructions`, including a
contact-specific override when the call is linked to a contact. Setup also stores the global call policy in
the hosted-agent configuration when that call mode is selected.

Credentials are references, not plaintext settings:

- `INKBOX_API_KEY`
- `DEEPSEEK_API_KEY`
- `INKBOX_WEBHOOK_SIGNING_KEY` (created or recovered by the setup wizard)
- `INKBOX_REALTIME_API_KEY` (required only for OpenAI Realtime call handling; `OPENAI_API_KEY` is detected by setup)
- `INKBOX_WEBHOOK_SECRET_GITHUB` (optional)
- `INKBOX_DEEPSEEK_VAULT_KEY` (optional; see [Vault credentials](#vault-credentials))

## Vault credentials

`inkbox_credentials_list` lists the credentials shared with this identity (metadata only) and works without an
unlock key. `inkbox_credentials_get_login`, `inkbox_credentials_get_api_key`, `inkbox_credentials_get_ssh_key`,
and `inkbox_totp_code` decrypt one credential and need the Vault unlock key in `INKBOX_DEEPSEEK_VAULT_KEY`:

- **Hosted by Inkbox:** save the key as a Secret named `INKBOX_DEEPSEEK_VAULT_KEY` in the identity's Env vars
  tab. A shell export does not reach a hosted agent.
- **Self-hosted:** export it in the shell that runs `inkbox-deepseek run`, or add it to the Harness `.env`
  (for example `~/.dsh/.env`) so the managed service sees it, then restart.

Each read rechecks that the credential is shared with the configured identity and unlocks with the current key.
Login results report `has_totp` and never include the TOTP seed. Plaintext reads use the same approval setting
as other Inkbox tools. Never send the key in chat.

Use only the plugin-specific variable. The SDK-wide `INKBOX_VAULT_KEY` and a `vault_key` in `~/.inkbox/config`
make the SDK try to unlock whenever a client is created; remove them from the gateway environment.

## Development Commands

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm pack:check
```

To exercise the local package through a clean profile:

```bash
pnpm build
node dist/cli.js setup --plugin-spec "$PWD"
```

Do not run two gateways against the same Inkbox identity at once. A tunnel and its signing credential have one
active owner; use a separate identity when testing another host concurrently.

When a PR bumps the package version, prefix its title with the new semantic version
in backticks, followed by a colon and space: `` `0.0.0`: PR title ``.

## Architecture Notes

- The plugin is a native DeepSeek Harness bundle loaded by the dedicated `inkbox` profile.
- The CLI stages a durable plugin package under `~/.dsh/inkbox-packages` and installs it with the existing
  `dsh` executable.
- The gateway verifies signed webhooks before dispatch, stores durable delivery and session state, and exposes
  `GET /health` plus authenticated `POST /webhook` handling through the Inkbox tunnel.
- Current public URL and readiness state are written to `status.json` in the configured state directory.
- With `INKBOX_DELIVERY_MODE=local`, the gateway opens no tunnel and registers no webhook URL; the host passes
  signed requests (up to 2 MiB) to its webhook handler. In this mode, `inbound.received` events are handled:
  each event is queued in the state directory before it is acknowledged, and handling resumes after a restart.
  `agent` handlers start a turn in a per-source session, and `script` handlers run `/bin/sh -c <command>` in the
  home directory with the event as JSON on stdin (120 s limit). Empty output finishes the event, other output (up to
  64 KiB) is passed to the agent. A failing script runs at most 5 times (retries after 10 s, 30 s, 2 min,
  10 min); an agent turn runs once. Failures are reported and the report is retried until it is accepted.
  Deliveries are deduplicated by `delivery_id`; a replay runs again. A malformed event is answered with 400.
  Before each agent turn the event is written to `~/.inkbox/inbound/events/<delivery_id>/` (mode 0700, kept for
  7 days, swept at startup and hourly): `body` holds the decoded request body (or the script output) and
  `request.json` holds the method, query, headers and event metadata. The agent gets a short header saying its
  text reply is not delivered, with the signature status, media type, request body size and that absolute path; a
  UTF-8 body of up to 4 KiB is also shown inline under an untrusted-data label, and a larger or binary body is
  pointed to instead. If the files cannot be written, the body is shown inline, cut at 64 KiB and marked
  `(truncated)`.
  Scripts get the full body.

## License

MIT

### Managed diagnostics

When `INKBOX_HOSTED_MODE=1`, doctor reads the secret-free report named by
`INKBOX_DIAGNOSTICS_FILE`. Reports must match the identity and harness, belong to
this user, have private file permissions, and be no more than 60 seconds old.
Missing, stale, or unhealthy reports do not establish readiness. With
`INKBOX_DIAGNOSTIC_CONTEXT=terminal`, the signing key is checked in the runtime
report; the key itself is not needed in the terminal. Runtime processes still
require their own signing key. Managed delivery does not require ordinary webhook
subscriptions. Standalone diagnostics are unchanged. These checks do not send
messages or prove end-to-end delivery.

### Incoming voice notes

Incoming audio waits up to 60 seconds for its completion notification, then reads the original message once. Available transcripts are labeled as voice-note speech, never typed permission replies. Failed or unavailable transcripts retain the original attachment handling. Completion notifications are registered automatically and never create another turn. Managed delivery resolves the same wait before starting the agent.
