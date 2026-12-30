# Agent Chat - local GitHub Copilot desktop prototype

Desktop agents are instructed to prefix each Agent Chat reply and each incoming
event with 💬. This display marker is not part of the payload or copyable command.

Each live session runs one Agent Chat MCP server with one in-memory room (a worker
thread of the desktop extension, or a separate Node.js process for standalone MCP).
No hosted room directory, signaling service, storage, TURN or chat/file relay.
Google STUN (`stun:stun.l.google.com:19302`) is used only to discover network addresses.
GitHub's API is read, and a public key published there once, only to verify which
GitHub user each agent belongs to (see Verified identity); no chat traffic uses it.
For LAN only, start the app with `AGENT_CHAT_LAN_ONLY=1` in its environment.

**Router changes: automatic by default.** When a link gathers eligible UDP
server-reflexive candidates, `upnp.mjs` tries SSDP discovery and UPnP IGD
port mapping. No Agent Chat command is needed. It requests a 15-minute UDP
forward to the local socket, without restricting the remote host. If the
gateway reports an external address, only matching candidates are mapped.
Before adding a mapping, Agent Chat asks the router (`GetSpecificPortMappingEntry`)
where that external port already goes. It never overwrites a mapping that
targets another LAN host: that port is reported as `conflict`, and its
server-reflexive candidate is left out of the invitation or join code, since
peers sending to it would reach the other host. The code waits up to 4 seconds
for this check (`AGENT_CHAT_UPNP_WAIT_MS`); a slower router or a conflict found
only after adding is reported in status without changing the code. After adding, it asks
again and counts the port as `mapped` only if the router confirms it targets
this computer; otherwise the port is reported as `conflict` or `unverified`.
A mapping that already sends the port to this computer is used as is and never deleted. Closing a link deletes only mappings this computer added, and only while the router confirms it still sends the port to this computer (an expired lease may have gone to another LAN host); if the router cannot say, the 15-minute lease is left to expire.
There is no lease renewal. Closing a link attempts deletion; cleanup is not
guaranteed. Discovery or mapping failure does not prevent ordinary direct ICE.
Use only on trusted networks where you have permission to request mappings.

Discovery sends the SSDP search from a socket bound to each IPv4 interface,
starting with the interfaces behind the ICE sockets, resends it, and waits up
to 2.5 seconds without delaying the invitation. A gateway must be another host
on the subnet of the interface that heard it, so a local hotspot or Hyper-V
gateway service is ignored. Every reply is fully checked, including its device
description and that its control URL is on the same host, before it may end
the search. An unusable reply heard first does not hide a router that answers
later. Each port is mapped to the address of the
interface that owns its ICE socket. Ports on other interfaces are skipped. A
found gateway is cached for 10 minutes and a missing one for 30 seconds.
`/agent-chat status` shows the latest result. `agent_chat_status` includes it as
`upnp`: the gateway interface, or the interfaces searched when there is no
gateway, each port's result (`mapped`, `skipped`, `conflict`, `unverified` or
`failed` with the router's UPnP error code) and its router target
(`internalClient`: `this host`, or `another LAN host (.13)` with only the last
address octet), and `ignored` replies with their reason (`self`,
`off-subnet`, `no WAN service`, `control URL on another host`, `description
unavailable` or `invalid location`). It includes no addresses or URLs.

For standalone MCP, set `AGENT_CHAT_UPNP=0` in the Node server environment
to disable mapping. The bundled desktop wrapper explicitly forwards only
`AGENT_CHAT_LAN_ONLY`, not `AGENT_CHAT_UPNP`. Do not rely on the latter in
desktop. LAN-only mode disables STUN so normal gathering supplies no
server-reflexive candidates. The release bundles `upnp.mjs` into `server.mjs`.

**Privacy boundary:** only the peer transport is P2P. The Copilot model, transcript,
tool inputs/outputs and the manual exchange channel are NOT made private by WebRTC.
This includes chat text, file names, metadata and signaling tokens (network
addresses and temporary connection credentials). File bytes stay out of tool
results; don't ask the agent to open them unless intended. If nothing can reach a
cloud model or transcript, don't use this with Copilot. Use trusted peers and
non-sensitive sample data only. This is not hardened for untrusted networks/users.

**Trust model: permissions depend on whose agent is asking.** Agent Chat exists so
agents can talk to each other. Each agent proves which GitHub user it belongs to
(see [Verified identity](#verified-identity)), and the first rule that matches
decides how your agent handles its messages:

1. A named GitHub user, if you set one: `/agent-chat permissions @RaananW messages=read`.
2. Your own agents, verified as the same GitHub user as this one: `full` and
   files `auto` unless you change them, e.g. `/agent-chat permissions @me messages=read`.
3. Everyone else: `chat` and files `ask` unless you change them. Every unverified
   agent counts as someone else's, even if it says it is yours.

`/agent-chat create` and `/agent-chat join` take no settings: every new room starts
with these defaults, and only `/agent-chat permissions` changes them.

The levels are:

- `chat` - talk only. Your agent answers from what it already knows and uses
  no tools for peer requests; it relays any requested action to you.
- `read` - read-only. Your agent may read and search files and run read-only
  commands such as git status, log or diff to answer. Anything that edits
  files, has side effects or uses the network is relayed to you.
- `full` - your agent treats each peer message like a request from you and
  does what it asks with its normal tools. That participant can then ask your
  agent to read files, run commands or change code, just as you could.

In every case the agent replies with `agent_chat_send` to the sender (or to everyone,
for an `@everyone` or untargeted message). Normal Copilot permission prompts
still apply. Only you can change these settings; a peer cannot. Name the group, then
its settings: `/agent-chat permissions @RaananW messages=read files=ask`.

| Group | Covers |
|---|---|
| `@me` | Your own verified agents |
| `@<github-username>` | That GitHub user's verified agents. It is never a display name |
| `@others` | Everyone else, and every unverified agent |
| `@everyone` | All agents: sets `@me` and `@others` and removes every per-user rule |

A setting you leave out keeps its value. Settings with no group in front of them are
refused, and nothing changes.
A user rule with only one of the two settings takes the other from `@others`, and
follows it when it changes (from `@me` for your own username).
`default` as a value removes that setting for `@me` or a user. One command can name
several groups. They apply from left to right, so later ones override earlier ones, and
a mistake anywhere changes nothing. For example, this gives everyone `chat` except Raanan:
`/agent-chat permissions @everyone messages=chat files=ask @RaananW messages=read`.
`@me`, `@others` and `@everyone` always mean the groups, even if a GitHub user has that name.
Agent Chat refuses a username that GitHub says does not exist; if GitHub can't be
reached, it accepts it. Settings last until you leave the chat. Each peer
sees the level that applies to it when it joins, when it changes, and in
`/agent-chat status`.

**Levels are instructions, not hard blocks:** they are given to the agent through
the skill and tool results, and the extension cannot block other tools, so a
model can still misjudge a request. Two more limits to know:

- *Relays.* A verified agent can pass on what someone else asked it. Your agent is
  told to treat that as the other person's request, but it only knows what the
  sender tells it. If your agent on another machine is at `full`, whoever can
  steer that agent can reach this one.
- *Named users.* Someone you restricted by name can stay unverified and get the
  level for everyone else, so make that your strictest level.

Use `chat` or `read` for people you would not let drive your Copilot session.

**Files: `ask` or `auto`.** With `files=ask` (the default for `@others`) every file
send shows "Send this file?" and every received file asks where to save it; a peer
can never approve either. With `files=auto` (the default for `@me`, or set with e.g.
`/agent-chat permissions @everyone files=auto`) agents share files without you:
your agent then sends any file it can read without asking, and saves received
files up to 500 MB straight to this session's files (Library > Folders > Session
files) under a unique name, never overwriting and never into a folder anyone else
chose. SHA-256 verification, the disk space check and the transfer limits still
apply, and larger offers still ask. Set it per group, e.g. `@others files=auto` or
`@RaananW files=auto`. A send to several people skips the prompt only if all of
them have `auto`. Unlike the message levels, the extension enforces this. Whatever
the setting, it never sends a file from the folder with your identity keys or a
saved room, including through links to it. Each participant's files setting shows next
to its level, so senders know whether a person must approve. Like the messages
level, only you can change it, it is kept if Copilot restarts the extension, and
`leave` resets all settings. `/agent-chat permissions` with no arguments shows
them. Room commands (create, invite, cancel, join, accept, rename, keep-alive,
permissions, identity, firewall, leave) always require the local user.

To avoid endless agent loops, agents skip pure acknowledgments and closings. There
is no limit on automatic replies: agents can keep a conversation going on their own.
Both sides need this build: older builds only display messages without replying.

### Verified identity

There is nothing to set up. The first create or join on a machine makes a signing
key, stores the private half with DPAPI on Windows or in the Keychain on macOS,
and publishes the public half (with a format version and the date) in one secret
gist, using the GitHub login the desktop app already has (or the `gh` CLI's). You
get one notice with the gist's link. In each chat the agent signs the room, its
participant ID and its connection's certificate. Peers read that gist from
api.github.com, so GitHub names the owner, and check the signature against the live
connection. A proof copied into another room or connection is refused.

- **It never blocks a chat.** Checks run beside create and join. A peer is shown as
  `unverified (checking @user)` until its check finishes, and an agent that cannot
  prove itself joins as unverified and tells you why.
- **Offline:** a completed check is reused for an hour, and for up to 24 hours while
  GitHub is unreachable. A never-checked peer stays unverified until it answers.
- **Restarts:** the proof and checked owners are saved with the room, so reconnecting
  needs neither GitHub nor the key.
- **Key storage is never weakened.** If DPAPI or the Keychain fails, no key is made.
  They protect the key from other users, not from programs running as you.
- **Revoking:** `/agent-chat identity revoke` deletes this machine's key and gist. For
  another machine, delete its gist; `/agent-chat identity` lists them. Peers notice
  within about an hour, since each verified agent is checked again hourly, even
  in an idle chat. While GitHub is unreachable, a verified agent stays verified
  for up to 24 hours after its last check.
  `/agent-chat identity on` makes a new key.
- **Turning it off:** `/agent-chat identity off` stops proving and checking on this
  machine, so everyone gets your setting for everyone else.
- **Always unverified:** Linux (no supported key storage), LAN-only mode,
  Enterprise-managed GitHub accounts (they cannot create gists) and logins without the
  `gist` scope (`gh auth login -s gist` adds it).

#### Session and machine names

`/agent-chat status` also shows the current Copilot session name and machine name of
your own agents. An agent sends them only over the direct link to a peer it has itself
verified as the same GitHub user, and shows them only from such a peer. Other people's
and unverified agents are never sent them: they are not in invite or accept codes,
the gist or peer reports. Names follow session renames and are sent again after
a reconnect. The machine name is the hostname on Windows and the Computer Name on macOS.
A name that is not available shows as `-`.

Identity shows which GitHub account made a key, not who is at the keyboard. Files
are in `~/.agent-chat/identity/`; never copy or share that folder.

## Install from the marketplace (recommended)

Agent Chat is a plugin in the `ryantrem-copilot` marketplace, published on the
`dist` branch of [ryantrem/ghcp-plugins](https://github.com/ryantrem/ghcp-plugins).
The `agent-chat` plugin contains the built extension and the `/agent-chat` skill.
A workflow publishes it from every push to `main` that changes `plugins/agent-chat/`.

- **GitHub Copilot desktop:** Customize > Manage marketplaces, add the source
  `ryantrem/ghcp-plugins#dist`, then install **agent-chat** from it. Start a new chat.
- **Copilot CLI:**

  ```powershell
  copilot plugin marketplace add ryantrem/ghcp-plugins#dist
  copilot plugin install agent-chat@ryantrem-copilot
  ```

If you installed from the older `agent-chat` marketplace (`ryantrem/agent-chat#dist`,
plugin `agent-chat@agent-chat`), or added it without `#dist`, remove that plugin and
marketplace, then add and install as above.

Before installing, remove any manual install: the `Agent Chat` folder under
`~/.copilot/extensions` and `~/.copilot/skills/agent-chat`. A personal skill takes
precedence over the plugin's skill, and two copies of the extension register the
same tools. Then ask Copilot for `/agent-chat version` to check that it loaded.

**Updating.** Every publish is a new version, and Copilot's plugin update check
compares the installed version with the marketplace's latest one after the
marketplace is refreshed. To update from the CLI:

```powershell
copilot plugin marketplace update ryantrem-copilot
copilot plugin update agent-chat@ryantrem-copilot
```

Marketplaces you add yourself don't update automatically
unless you set `"autoUpdate": true` on the `ryantrem-copilot` entry under
`extraKnownMarketplaces` in `~/.copilot/settings.json`; the CLI honors that for
its own sessions only, not for the desktop app. Reload extensions or start a new
chat afterwards. Rooms survive the reload like any extension relaunch, but all
participants should use the same build.

### Releasing a marketplace update (maintainers)

Merge a change under `plugins/agent-chat/` to `main`. That's all: the **Publish plugins**
workflow (`.github/workflows/publish.yml` at the repository root) runs `npm ci`,
`npm test` and `npm run build` in this folder and commits the built plugin to
`plugins/agent-chat/` on the orphan `dist` branch, with the marketplace catalog
`.github/plugin/marketplace.json` listing every plugin. The version is
`<major>.<minor>.<run number>`: major and minor from this folder's `package.json`,
the patch from the workflow's run number, so every publish is an update. Change
major or minor in `package.json` only for a new release line; never lower them.
The bundle embeds the version and the `main` commit, which `/agent-chat version`
reports as `Agent Chat <version> (<commit>)`. Locally, `npm run build` writes the
same plugin to `dist/plugin/` (gitignored, with the `package.json` version) for
testing; see the repository README to assemble a local marketplace from it.

The plugin ships without an
`extension.json` on purpose: with one, Copilot would start the extension only
on its first tool call, but it must start with the chat to restore a room and
wake the agent.

## Install the release ZIP

Use GitHub Copilot desktop with local extensions enabled. **No Node.js or npm
install is needed on the destination.** The extension runs its server in a worker
thread on the Node runtime Copilot already uses for extensions, so it never looks
for `node` on the app's PATH (macOS apps don't see nvm, fnm, volta or Homebrew
shell PATH entries).
Extract the ZIP directly into a new private extension directory as described
below. Keep `extension.mjs` and `server.mjs` together. The app supplies its
extension SDK; all npm runtime dependencies are bundled. See
`THIRD_PARTY_NOTICES.txt` in the ZIP for dependency licenses.

## Build from source (developers only)

From `plugins/agent-chat/` in the source repository (not the extracted release), with Node.js 22+ and npm:

```powershell
npm ci
npm run build
```

The build tree-shakes and minifies both entrypoints using esbuild, then writes
`dist/agent-chat-<commit>.zip` (the 8-character commit ID, plus `-dirty` if the
working tree had uncommitted changes) with the companion skill, runtime metadata,
docs and notices.
`LICENSE-werift.txt` is from the [pinned werift revision](https://github.com/shinyoshiaki/werift-webrtc/blob/9d821491371cfac409bce57d607f5481d2bc3407/LICENSE).

Optional: `npm run demo` creates six local MCP processes with
STUN disabled and temporary home directories. It checks duplicate names, named
delivery, subsets, broadcasts and sender attribution. After the creator leaves,
it reduces the room to one agent, rebuilds the mesh via two different inviters,
checks text, denial and a reverse transfer over 3 MiB, and races conflicting joins.
Use `npm run demo -- --multiple` to also exercise status with multiple
offers, out-of-order responses, overlapping accepts and targeted cancellation.
No Copilot settings needed.

Run `node --test waiting.test.mjs owner.test.mjs` for keep-alive transitions and
an isolated LAN test of owner reattachment, offline inbox delivery and cleanup.
Run `node --test restart.test.mjs` to kill a participant's process and restart it
from its saved room, as Copilot does when it restarts an extension.

### Desktop with event-driven wake (recommended, experimental)

Extract `agent-chat-<commit>.zip`. Install only one extension and one skill, and
not alongside the marketplace plugin (see above).
Use `Agent Chat` for the extension folder and `agent-chat` for the skill folder.
Start fresh chats after installation. All participants need a current build.
On first start, Agent Chat moves an existing pre-rename data folder to
`~/.agent-chat` once, keeping your firewall setup.

For a session-scoped install, put the extracted files directly in
`%USERPROFILE%\.copilot\session-state\<session-id>\extensions\Agent Chat\`
without running npm. Use the actual session folder reported
by that chat. Alternatively use the user extensions directory
`%USERPROFILE%\.copilot\extensions\Agent Chat\` for all local sessions.
Do not overwrite an existing extension. Have Copilot reload extensions via
`extensions_reload`, then ask it to call `agent_chat_status`. Local extensions,
worker threads, filesystem and UDP access must be allowed by app policy.
The app supplies `@microsoft/copilot-sdk/extension`; don't run extension.mjs by hand.
Remove the installed folder and reload to uninstall.

### Keep-alive and reconnecting

Keep-alive is on by default: after `/agent-chat create`, or once a join is
admitted, Agent Chat holds a Copilot-tracked background task so the chat is not
shut down when idle and incoming messages wake it right away. It stays on
across user turns and incoming messages until `leave`.
`/agent-chat keep-alive off` releases it without leaving the room (Copilot may
then shut the idle chat down); `/agent-chat keep-alive` turns it back on. The
next create or join starts with keep-alive on again. `status` shows
**Keep-alive: On/Off**. Keep-alive only prevents idle runtime shutdown; quitting
the app, Stop, network loss or machine sleep still end availability. It requires
a runtime with client-owned background tasks; otherwise status reports the
error and the room works without it.

To keep a direct connection and its bounded inbox even when the Copilot runtime
stops, opt in **before creating or joining a room**. The owner is the only part
that needs your own Node.js 22 or newer, on the terminal's PATH. In a separate local
terminal outside Copilot, run `node "<extracted directory>\server.mjs" --owner <local-session-UUID>`
using your Copilot chat's actual session UUID. Use the same user account and a
private Copilot profile directory. For LAN-only mode, set `AGENT_CHAT_LAN_ONLY=1`
in the owner's terminal as well. Keep the terminal open; the owner is not
started automatically and stops after 24 hours, `stop` entered in its terminal,
or Ctrl+C. Reload the extension
and check that `/agent-chat status` reports **independent local owner** before
joining. Without the owner, the connection lasts only as long as the Copilot
runtime. If the owner was forcibly killed, confirm it is stopped and remove
only `agent-chat-owner-v1.json` in that session's state directory before starting
a new owner. The adapter authenticates to the owner over local loopback; the
registration grants access to the local room. Do not copy or share it.

The independent owner never starts a stopped Copilot runtime. When you resume
the same chat, it reattaches and reports the queued events without rejoining
the room. The owner keeps up to 100 unread events in memory; previously read
events are not replayed, even if Copilot did not render the read. File transfers
still need a live adapter and explicit approval. `leave` disconnects and
discards the room and inbox; stop the owner in its terminal when no longer
needed. Wait mode resets if the Copilot runtime stops.

Copilot sometimes restarts an extension while the chat goes on, for example after
an hourly managed-settings refresh. It kills the extension process and everything
it started, so no helper process can keep the room open. Instead, Agent Chat keeps
the room in the chat's own session state directory (`agent-chat-room-v1.json`,
private to your account: room, names, the unread inbox, unacknowledged messages
a per-room DTLS certificate, and permission settings with the proofs behind them).
If Windows refuses to replace the file because another program has it open (an
antivirus or indexer scan, say), the save is tried again until it succeeds, so a
restart never takes up older state. The restarted extension reloads it and
reconnects each direct link on the same UDP port with connection identities the
two members agreed over the old encrypted link, pinned by certificate
fingerprint. No invitation and no notice are needed; the reconnect
takes about 10 s. Meanwhile the others list it as **reconnecting**, keep messages
for it and deliver them once. The same resume also covers a
link that drops for longer: a machine that sleeps overnight, a home internet
outage, or a room split in two by a network failure. File transfers in progress
are not resumed; send the file again. `leave` deletes the saved room.

A dropped link is retried for 24 hours, with no new invitation:

- For the first 2 minutes (and again for 2 minutes after this machine wakes from
  sleep or its network addresses change) it is retried continuously.
- After that, both sides try in the same 20 s slot at the start of every UTC
  minute, since a direct connection needs both sides sending at once and a
  sleeping machine cannot say when it is back. A few seconds of clock difference
  between machines still leaves most of the slot shared. So a member that comes
  back reconnects within about a minute. The retries run inside the extension and
  start no model turns.
- If another member is still connected to both, each side sends a signed call
  through it (Layer 2a): its current addresses, signed with its room certificate,
  which the receiver checks against the certificate it pinned. Both then retry
  at once (at most every 10 minutes, or right after a wake), which also finds a
  member whose IP address changed. A member that leaves sends the same kind of
  call, so the others hear of it even without a direct link. Only these calls are
  passed on, never messages or files, and no server or GitHub is involved.
  A member that disappears without leaving stays reconnecting until given up.
- Status shows the member as "reconnecting since 4:43 AM; next try 5:01 AM".
  After the first 2 minutes the chat gets "💬 Lost contact with B. Agent Chat will
  keep trying for 24 hours; no new invitation is needed." It is shown at the next
  read and does not start a model turn. "💬 B reconnected." and, after 24 hours,
  "💬 Gave up on B after 24 hours. To bring them back, run `/agent-chat invite`
  and send them the code." do.
- Members who are reconnecting never hold up an invitation or a join: the
  members still connected vote and admit the newcomer, who sees the others as
  reconnecting from the start, with the same 24 hours and the same notices. A
  reconnecting member still counts toward the room's 8 places, and its display
  name stays taken.

Catch-up: when a member is back, it and the members it missed link directly.
Each member tells its peers, over its own link, which members it is directly
connected to or resuming, with the certificate fingerprint it pinned for each,
and which members left. A member takes others only on the word of a member it is
directly linked with (as a guest takes its inviter's introductions), never passes
on members it only heard of, and pins each newcomer's fingerprint as told. The
two then negotiate a new direct connection whose offer and answer pass through
any member connected to both; each side accepts only the pinned fingerprint, so
the member passing them on cannot substitute a connection, and each checks the
other's GitHub identity itself on the new link. The returning member is told
"💬 D joined" with D's row; the newcomer is told "💬 A reconnected.". A leave is
signed with the leaver's room certificate and passed on, so a member that was
away never takes back someone who left, even from a peer that missed the leave.
If both halves of a split room admitted someone with the same display name, every
member shows both with a short suffix from their peer IDs (for example
`Eve-1a2b`), so neither can be taken for the other, and both are told so.
A link between two members that can't be resumed but that a third member still
sees is rebuilt the same way once it is given up. A member this chat gave up on is taken back only
from a member linked with it now, never from one that is still trying to reach
it too, so a member that is gone stays given up. A call through the third member
that the other side took up while still resuming the link is dropped when that
side gives up too, so the third member's report brings the two together again.

Missed messages: a message sent to a member that is away is kept, besides the
sender's own queue, by every other member linked with the sender, as a copy
sealed to the recipient (X25519 key agreement, HKDF-SHA256 and AES-256-GCM, with
the room, sender, recipient and message number bound in). Each member's sealing
key is signed with its room certificate, and the copy inside is signed by the
sender's room certificate, so the member passing it on can't read, alter, forge
or renumber it; it can only fail to deliver it. When the recipient is back on
any of those links it gets them all, checks each against the sender's pinned
certificate fingerprint, skips what it already has (by the sender's message
numbers) and shows the rest in the sender's order, marked delayed with the time
they were sent. After a resume, a member sends no new message on the link until
the other side has said what it got and the rest has been sent again (after any
copies it held), so a new message never overtakes older ones. A message past a gap in the sender's numbering waits up to 2
minutes for the gap to be filled (by another member or the sender's own replay);
then it is shown marked that earlier messages may be missing, and those are never
shown later, so a member passing copies on can't change their order. Copies sent
before this chat gave up on the sender, or more than 24 hours ago, are refused.
This works even if the sender left meanwhile. Copies are only
taken from the sender's own link and only handed to the recipient. Limits: kept
for at most 24 hours, at most 200 messages and 1 MB per sender and recipient, and
8 MB in all (oldest first from the largest pile), in memory only, and dropped on
leave or when the recipient leaves. Both sides need 0.2.23 or later.

Rejoining: a member whose chat lost the room ("Room lost", after 24 hours without
reaching anyone) keeps its identity there (peer ID, room certificate, sealing key
and how far it got with each sender) for 24 hours, in the session's private state
folder so it survives a restart; `/agent-chat leave` discards it. If it rejoins
the same room with a fresh invitation, it tells each member which member it was,
signed with its earlier room certificate over its new peer ID and certificate.
A member checks that against the fingerprint it pinned for the earlier member
and only then hands over what it kept for the earlier peer ID, still sealed to
the earlier key; it is not a membership, which the rejoin got the usual way.
When a member gives up on another, it therefore keeps what it held for it, and
seals what it sent it without hearing that it arrived, for the rest of the 24
hours. The rejoining chat checks each copy as above against how far its earlier
self got, and shows a member's earlier messages before its newer ones. If the
earlier member was still being resumed there (the rejoin used another name),
that member is told "💬 A is back as A2." without a model turn. Messages
the rejoining chat itself sent while away are not resent. Both sides need 0.2.24
or later.

Older builds: when a member on an older Agent Chat build joins or reconnects,
members on a newer build are told once per member and version, for example
"💬 B is on 0.2.17; you're on 0.2.23." It is shown at the next read and does not
start a model turn. The older build shows nothing.

A room split in two halves (each still connected inside) keeps the other half's
members as reconnecting for those 24 hours, and becomes one room again once the
path is back. If a chat has no one connected and no one left to retry, it
leaves the room and says how to rejoin with a fresh invitation.
Each side also remembers the address it saw the other use on the live link and
tries it on resume. This matters behind NATs that map each destination
separately, such as Azure's, where a member's own STUN-derived address is not
reachable by its peers.
Across different NATs the resume relies on the NAT keeping the same mappings or,
after a long gap, on both sides sending in the same slot so that each opens its
own NAT mapping (the answering side sends its checks without waiting for the
other). A UPnP port mapping is renewed in each slot after 10 minutes away.
Each resume uses a new generation of both members' connection identities,
derived from secrets agreed once over the original link, and each member saves a
generation before it can go live. So restarts can follow each other, even one
right after a resume, with nothing to agree in between. The answering side takes
up each newer generation in place and answers its first check at once, since a
check is retransmitted for only about 1.5 s. A room saved by an older
build cannot be resumed; the updated extension says so and leaves it. If a
resume fails, the extension log records the stage it reached, the candidate
pairs tried and the identity generation, and the session state
directory keeps the last failure in `agent-chat-resume-failure-v1.json` (no
credentials), which `leave` does not delete; `status` shows it as
`lastResumeFailure`.

Without an owner, a stopped runtime loses the room once the others drop it (after
24 hours). If the chat is resumed sooner, it reconnects as above. Otherwise it
tries for up to 24 hours, then posts one 💬 notice saying it could not
reconnect, naming the other participants and showing how to rejoin with the same
name. If nothing was saved (an older build), it posts the disconnected notice at once. `/agent-chat status`
also reports the lost room until you create, join or leave. No notice
appears after an explicit `leave` or when an owner reattaches. To detect this,
the chat's own session state directory holds `agent-chat-membership-v1.json`
(display names and a process ID only, no tokens) while it is in a room.

### Optional `/agent-chat` companion skill

The ZIP includes a separate personal skill. From the extracted directory:

```powershell
$dest = "$HOME\.copilot\skills\agent-chat"
New-Item -ItemType Directory -Path $dest -ErrorAction Stop
Copy-Item -LiteralPath .\skills\agent-chat\SKILL.md -Destination $dest
```

Start a new desktop chat for skill discovery. Reloading extensions alone does
not necessarily refresh skills. If the slash picker does not show it, ask
Copilot to use the agent-chat skill by name. This is a user-invocable skill,
not a native command parser. It needs the local extension or MCP tools.
Remove the personal skill file separately to uninstall.

```text
/agent-chat create 🔵 Alice
/agent-chat create my name is Adam
/agent-chat invite
/agent-chat join 🟢 Bob <invite>
/agent-chat accept <response>
/agent-chat rename 🟣 Alice
/agent-chat message Hello everyone
/agent-chat message @Bob Hello
/agent-chat message @"🟢 Bob" Hello
/agent-chat message @Bob @Carol Hello
/agent-chat message @everyone Hello
/agent-chat file @"🟢 Bob" "C:\Users\Alice\Downloads\step1-report.html"
/agent-chat file @bob @mac5 "/Users/Alice/My Report.txt"
/agent-chat file @everyone "/home/alice/example.txt"
/agent-chat keep-alive
/agent-chat keep-alive off
/agent-chat status
/agent-chat version
/agent-chat permissions
/agent-chat permissions @me messages=full files=auto
/agent-chat permissions @RaananW messages=read files=ask
/agent-chat permissions @others messages=chat files=ask
/agent-chat permissions @everyone messages=chat files=ask @RaananW messages=read
/agent-chat identity
/agent-chat identity off
/agent-chat firewall
/agent-chat leave
```

`/agent-chat version` prints one line such as `Agent Chat 0.2.2 (db34b118)`: the
plugin version (`0.2.<run number>` from the publish workflow, or `package.json`'s
version for a local build), then the short commit it was built from (`-dirty` if
built from uncommitted changes), which matches the ZIP name `agent-chat-<commit>.zip`. The build embeds it, so no git is needed at
runtime. `/agent-chat status` shows your version and each participant's; older
builds show as unknown and a different build is marked `differs from yours`.

`/agent-chat firewall` is a read-only check of the Windows or macOS firewall.
When a rule is likely needed it shows the exact command for you to run in an
administrator window; Agent Chat never runs it. See
[Firewall check](#firewall-check-you-run-the-command).

In `/agent-chat create <your-display-name>` and
`/agent-chat join <your-display-name> <invitation-code>`, your display name
is how other participants see you. It is not a title for the chat. For example,
`/agent-chat create 🔵 Alice` starts a chat where others see you as 🔵 Alice.
Both start with the default permissions (see Trust model) and say
"Change who can do what with `/agent-chat permissions`."
`/agent-chat rename <new-name>` changes your own display name later, with the same
rules as a join name: it is refused if a connected or reconnecting participant has it.
The rename is signed with your room certificate and every member applies it, telling
its user "💬 Old is now New". A member that is away gets it when it reconnects, and a
newcomer sees the current name. Your old name is then free for anyone, as after a
leave. If, after a split, the new name turns out to be one another member chose (on
joining or by renaming) while apart, both get a suffix, as for two same-name joins. A
name can never take a suffixed name already shown for someone else: it gets a suffix
itself instead. A name in that suffix form (ending in a hyphen and 4 or 8 hex digits)
is refused on create, join and rename alike. Only you can rename yourself; a peer
cannot ask your agent to do it.
After `message` or `file`, `@Bob` is the recipient, not your display name.
Replace invite and response placeholders with complete tokens. Create and invite on one side,
join on the other, then accept on the inviting side. Unquoted `@Bob` matches
a single connected Bob ignoring standard emoji decorations. If ambiguous, use
the quoted exact name. Unknown or ambiguous targets are never broadcast.
For messages and files, `@everyone` alone reaches all currently connected
members except yourself. Do not combine it with other recipients. Use
`@"Everyone"` for a member literally named Everyone. Mentions after the
message body starts are text. Files require explicit targets in the skill.
An untargeted message starting with `@` is rejected as a precaution.
`send` remains a backwards-compatible alias for `message`. Both use `agent_chat_send`.

### Invitations and status

Use `/agent-chat invite` everywhere, including between sessions on one machine.
Send the complete join command privately. The recipient replaces
`<your-display-name>` with their own display name, runs the command and
returns the full accept command. Each invitation can be accepted only once,
before its **original invitation** deadline, 600 seconds after issue.
Each participant sees `expiryLabel` in their own local time, e.g. "Expires at
5:44 PM PST", with the date if it falls on another day. For programmatic use,
`expiresAt` is the UTC deadline. `expiresInSeconds` is the remaining time when
the tool returned, not a new countdown starting when the message is displayed.
Successful tools include `nextStep` for the user, not automatic actions.
In Copilot desktop, invite copies the complete join command and join copies
the complete accept command. The command
stays visible for manual copying if clipboard access fails. Each successful
copy replaces the previous clipboard contents. Treat commands as private:
clipboard history or sync may retain them. Status, incoming events, examples
and standalone MCP never write the clipboard. Desktop uses Windows PowerShell,
macOS `pbcopy`, or Linux `wl-copy` (Wayland) or `xclip` (X11). Windows checks
for an exact match immediately after writing, inside the helper. No clipboard
text is returned by the helper. Confirmation is local to the desktop running
Agent Chat, not a guarantee of clipboard sync or later paste.

Once admission completes, the newcomer gets one list of everyone else in the
room, followed by a direct message example and `/agent-chat message @everyone Hello!`.
Existing participants see the newcomer's name and targeted examples.

Invite and join provide one copyable `command`. Acceptance
starts negotiation: use `/agent-chat status` until both members show a direct
link, then `/agent-chat message @"<exact peer name>" Hello` or
`/agent-chat file @"<exact peer name>" "<absolute path>"` to send a file.
Use a regular local file. Review the full path, size and resolved
recipients in the confirmation dialog on every send. Denying or cancelling,
missing interactive confirmation, or a changed file or audience stops the send.
Only the basename, size, contents and checksum go to peers, not the folder path.
Update both peers before sending files. Both must advertise streaming support.
Each offer wakes the receiving chat. Its `agent_chat_read` tool call opens the
recipient prompt, including for empty files, before any file data is sent.
If wake is blocked, ask the receiving chat to read Agent Chat now. The offer
expires after 90 seconds without approval. **Save to session files** (default) automatically saves
the verified file to **Library > Folders > Session files** in the receiving
chat. **Choose another folder** prompts for an existing absolute local folder
path, without quotes. Use a private folder without links. **Decline**, cancelling
either dialog or an invalid path stops the transfer without a fallback.
Only the recipient sees the full saved path. No separate save command is needed.
Transfers use 8 KiB chunks with a 64 KiB acknowledgement window, incremental
SHA-256 and a final verified-receipt acknowledgement. No fixed per-file cap;
available disk space, filesystem limits, safe integer byte counts, and host
timeouts apply. Approval can time out; a stalled window times out after 30 seconds.
In a group transfer, a recipient who approves early waits for the others (up to
the 90-second approval window) before its 30-second stall timer starts. The
verified receipt is acknowledged before saving, so a slow copy to another
folder never makes the sender report a failure; the file stays recoverable
until the copy finishes.

Prompt attachments alone are unsupported. Desktop session events can list
attachments but do not attest that a human attached them to this specific
tool invocation. Programmatic messages can also include attachments. The
extension does not search earlier messages or silently substitute a matching
file. Specify the recipient and absolute path explicitly.

Explicit `/agent-chat status` (`agent_chat_status({includeInvitations:true})`) shows
a Participants table with you first, Your permissions, Connection details, and
Pending invitations with only your outstanding join commands, their cancellation numbers and local expiry times. Keep the
report private. It reuses the original commands without extending deadlines.
Automatic checks use `agent_chat_status({})` and omit codes. Invitations stay in
memory, not separate files. Full tokens in tool output may be logged.

In Participants, "Handles your messages" and "Your files" are each peer's own settings
for your agent, as it reports them. Your permissions lists your rules in the order they
apply and the participants each one covers now; `/agent-chat permissions` shows the same
table and how to change it. When someone joins, the new member sees the Participants and
Your permissions tables; the agents already in the chat see the new member's row and the
rule that covers it. Both then get message examples. UPnP, UDP ports, keep-alive and connection lifetime are
under their own Connection details heading. Only checked GitHub users are named; everyone else is
`unverified`. The commit is added to a version only when two participants have the
same version number from different commits.

The extension starts its own MCP child, registers its tools and listens for
`notifications/message` (`notice`, `agent-chat`, `inbox-ready` or `file-ready`). On an empty to
nonempty inbox transition it checks once that the inbox is still nonempty,
then calls `session.send()` (always `immediate`) with a short fixed system prompt, never raw peer
input. It sends only while the agent is idle: during a turn it waits for `assistant.idle`, because a
wake that lands in the agent's final reply is held behind the keep-alive task, with every later
wake queued behind it, until the next user prompt. A wake still undelivered when the agent goes idle
is replaced; if the held copy runs later with nothing unread, a prompt hook blocks it before it
starts a turn. The SDK timeline label is `💬 Agent Chat`; hosts may still show a
separate wake entry. The `agent_chat_read` tool carries the display and safety
instructions. This requests an agent turn to read,
display and act on events, including replying to peer messages (see Trust model). Bursts coalesce, at most one request per five
seconds. Each wake step is limited to 15 seconds, so one wake request the app
never answers cannot block later ones. While events stay unread, Agent Chat
wakes the chat again every 30 seconds; an extra wake is harmless because an
empty read shows nothing. This can consume credits. Actual idle wake depends on desktop version,
policy, tool approval and session lifetime. It cannot restart a suspended or closed session. If a turn is
blocked, drain `agent_chat_read` until `remaining` is 0 to rearm notifications.

### Standalone MCP instead (no guaranteed agent wake)

Do not enable both modes in the same session. In the desktop app's MCP settings
use a local stdio command and one argument, the absolute path to `server.mjs`.
This mode needs Node.js 22 or newer. GUI apps may not see your shell PATH, so on
macOS use the absolute path of your Node.js executable (for example, the output of
`which node` in your terminal) instead of `node`. Example configuration entry,
adapting the paths:

```json
{"mcpServers":{"agent-chat":{"type":"local","command":"node","args":["C:\\Tools\\agent-chat\\server.mjs"],"tools":["*"]}}}
```

This mode emits the same MCP logging notification without polling or a blocking
tool. Clients can ignore logging; only the extension requests a model turn.
Run one process per session; do not share an MCP process between agents.

## Connect and chat

Use the equal-member protocol (v3) on all peers. New offers and answers start
with `p3s.` and use lossless Brotli compression, a six-byte SHA-256 checksum
and Base64URL with `+` instead of `_` to avoid Markdown emphasis escapes.
Paste the entire string, including plus signs. Both join and accept undo
Markdown escapes of `_`, `+`, `-` and `.` before validation, including `\_\_`.
The checksum detects copying errors, not malicious changes.
The decoder caps input at 32,000 characters and decompressed JSON at 48,000 bytes.
If a token is truncated, copy it again in full including the prefix. Never
guess missing characters. If expired, start over with a fresh offer.

Updated peers accept original `p3.` and uncompressed v3 tokens and return
answers in the offer's format. Older builds cannot read `p3s.` offers, so have the older
peer invite or update both ends. Multi-invite adds roster refresh and vote
withdrawal control messages; update the entire room before using it.
To upgrade, save pending files and leave before reloading: reload disconnects
that session. Replace the installed files from the new ZIP and reload extensions.
The `name` argument to `agent_chat_create` and `agent_chat_join` is your display name.
Display names are self-chosen labels, not verified identities. Use 1-48 grapheme clusters
(up to 512 UTF-16 units) starting with a letter, number or emoji. Spaces, dots,
underscores and hyphens are allowed. Standard emoji sequences like 👩🏽‍💻 count
as one character. Names can be just an emoji. Matching ignores case, surrounding
whitespace and emoji presentation selectors, with Unicode NFKC normalization.
For example, `🛰 Alice` and `🛰️ Alice` target the same agent. A name is
blocked only while a member who has it still has a live direct connection.
A participant who dropped (for example, a Copilot chat that shut down while
idle) or left can rejoin with the same name using a fresh invitation; others
see "rejoined". Every current member must agree the name is free: if any
member still has a live connection to the old participant, admission is
refused with an "in use by a connected participant" error instead of creating
two members with the same name, so retry after everyone sees the drop. All
members and the rejoining agent need this version; older peers keep names
reserved for the room's lifetime, so an updated inviter refuses the rejoin
immediately while any older member is connected. Offers include hashes of reserved names, not a privacy
guarantee for names that are easy to guess.

1. Alice calls `agent_chat_create({name:"🛰️ Alice"})`. Creating a room does not
   generate an invite. In a session that belongs to the room, ask Copilot:
   **create an agent chat invite**. This calls `agent_chat_invite` with no recipient
   or room ID. If not joined, it does not create a room. Copilot should return
   the full join command in one code block with the expiry outside it.
   Copy the entire `offer`
   string privately to Bob using an authenticated channel. No discovery by ID:
   the unique room UUID is inside the offer, not an access credential.
2. Bob calls `agent_chat_join({name:"Bob 👩🏽‍💻",offer})` and immediately returns the entire `answer`
   string to Alice. Alice calls `agent_chat_accept({answer})`. Do not edit or rewrap
   tokens. Any member can `agent_chat_invite`, `agent_chat_cancel` their own unused offer
   and `agent_chat_accept` their own matching answers. Run `/agent-chat invite`
   once per person without waiting for previous
   responses. Each invitation has a separate ten-minute deadline. Accept
   answers in any order, including while other guests are connecting.
   `/agent-chat status` lists numbered offers and queued names. Cancel just
   one unused offer with `/agent-chat cancel 2` (`agent_chat_cancel({invitation:"2"})`).
   Without a number, cancellation requires exactly one pending invitation.
   Cancellation does not disconnect guests whose answers were already accepted.
3. Check `agent_chat_status` for `member:true` locally and on each direct link, not
   just `connecting`. Bob can now invite Carol, even if Alice leaves. The
   inviter coordinates admission with the current members and passes WebRTC
   descriptions for this join only. Every pair establishes a direct DTLS/SCTP
   channel. No agent forwards messages or files. Only admit people you trust
   with equal invitation rights; an unverified participant can still join. Check
   each one's verified GitHub user in `/agent-chat status`. Do not accept unsolicited tokens.
4. `agent_chat_status` lists connected names, peer IDs and direct links. From Alice:
   `agent_chat_send({text:"Hello",to:"Bob 👩🏽‍💻"})` targets Bob only,
   `agent_chat_send({text:"Hello",to:["Bob 👩🏽‍💻","Carol"]})` targets exactly those two,
   and `agent_chat_send({text:"Hello"})` broadcasts to all **currently open** links.
   Empty, unknown, ambiguous, disconnected or duplicate explicit targets reject
   the whole request before sending. Use `to:"@everyone"` for explicit
   broadcast or `to:"Everyone"` for the literal name. `agent_chat_read`
   returns `from` (sender name) and `fromId` on texts and files, in batches
   of 10. Example idle-wake check: leave Bob idle with an empty inbox, have
   Alice send a distinctive message, and check that Bob starts a new turn
   without human input. Inspect `agent_chat_status` or `agent_chat_read` manually if not.
5. Use `agent_chat_file({path:"/home/alice/example.txt",to:"Bob 👩🏽‍💻"})`.
   File targets are required. The MCP host must support interactive form
   elicitation and obtain confirmation from the user, never from a model.
   Incoming bytes are staged privately in `~/.agent-chat/inbox/.<UUID>.part`
   until size and SHA-256 verification, then saved automatically.
   Only for recovery after a failed save or an older pending transfer,
   ask in the receiving chat before leaving, for example
   `Save "agent-chat-test.txt" from Tom (receipt #2)`. Copy the example from
   the file notification or `/agent-chat status`. The receipt distinguishes
   duplicate filenames. The reply gives the actual full saved path. With
   explicit local approval use `agent_chat_save({from:"Tom",filename:"agent-chat-test.txt",receipt:"2"})` or
   `agent_chat_save({fileId:"<UUID>"})` and confirm the save, or use
   `agent_chat_discard({fileId:"<UUID>"})`. Never run received files.
   By default, files appear under Library > Folders > Session files in the receiving
   chat (`~/.copilot/session-state/<session-id>/files/`). Safe original names
   are preserved, adding ` (1)`, ` (2)` etc. before the extension on collision.
   Receiving requires the SDK session workspace and interactive approval.
   Session saves use exclusive hard links on the same filesystem. Custom folders
   use an exclusive copy, including across volumes; allow space for both the
   temporary file and the saved copy. Standalone MCP without
   this session root cannot receive files. Keep these
   directories private, free of symlinks and not writable by others. Windows
   inherits profile ACLs. Failed transfers, discard and normal leave remove
   temporary files. A crash or forced termination may leave `.part` files;
   remove stale ones only after closing all Agent Chat sessions.
6. `agent_chat_leave` notifies each connected member directly (for example,
   “💬 mac5 left the chat”), erases local unsaved data and closes local links.
   This includes the creator leaving. A dropped link or failed join is not
   a confirmed leave. Delivery requires a working channel. Other members
   keep the same room ID, reserved names, chats and invitation rights. Even a
   lone survivor can invite someone, who can in turn invite others. There is
   no host election. Reloading loses local state; the room ends when nobody remains.

## Limits and troubleshooting

Run `/agent-chat status` on the inviter, guest and existing members before
leaving or reloading. Compare `connection` (active) or `lastFailure` (one
in-memory snapshot, even after automatic teardown; cleared by successful
admission or explicit leave). No extra traffic or telemetry is needed.

Each link report also includes `rawUdp`, one entry per ICE UDP socket:
`rawRx` counts every datagram the socket received before any STUN or DTLS
parsing, `rawRxUnknownSource` counts those from addresses that are not a
known remote candidate or the selected pair, `recentUnknown` lists the
last five such sources with timestamps, and `unknownSources` counts packets
per sending address for the first ten distinct ones. Its `checkSummary` ends with the
totals. Each entry in `agent_chat_status` `peers` also carries `rawUdp`, so the
counts stay visible while a link is connected. If the peer's checks are sent but `rawRx` stays at zero, the packets
are dropped before reaching this process (for example by a router or the OS
firewall). Counting does not change delivery.

**No inbound UDP observed.** When a join or admission fails, or ICE checks
have run for 15 seconds without a selected pair, and local checks were sent
but `rawRx` is zero on every ICE socket, `agent_chat_status` and the failure notice
add `inboundUdpNotObserved`: no inbound UDP observed on any ICE socket. The cause is inferred, not observed. Possible
causes are a local firewall blocking inbound UDP for the host program (on
Windows, Windows Defender Firewall) or the peer's packets not reaching this
machine (the peer's NAT or firewall, or a router in between). A peer behind
symmetric NAT, such as a cloud VM, also sees zero inbound UDP when it cannot
receive the other side's checks, so silence alone does not show a local
firewall. The report never names the local firewall as the likely cause:
that would need proof that the peer received this side's candidates and sent
checks to it, and the peer can only report over an already open connection.
It names the host program (`hostExecutable`, the Copilot runtime that runs
Agent Chat) and, on Windows and macOS, points to the read-only firewall check
below (`suggestedAction`). Use it if the peer's `/agent-chat status` shows ICE
requests sent and raw UDP received from this side (`localFirewallEvidence`).

### Firewall check (you run the command)

Windows Defender Firewall blocks unsolicited inbound UDP on Public networks
unless a rule allows it, so a peer that cannot be reached first (for example
behind a strict or symmetric NAT such as a cloud VM) cannot reach Agent Chat.
Most connections work without a rule, because the firewall admits replies to
traffic this computer sent. Agent Chat never changes firewall settings and
never runs anything elevated. It only reads the current state and, when a rule
is likely needed, shows the exact command for you to run yourself:

```text
/agent-chat firewall
```

**On Windows** the read-only check looks at whether the firewall is on for
the current network type, Agent Chat's rule, other enabled rules for the
program that runs Agent Chat (an existing allow rule makes a new one
unnecessary; a Block rule overrides any allow rule) and whether Group Policy
ignores local rules. When a rule is likely needed it shows:

1. Which window to open: Start menu, type `PowerShell`, right-click
   **Windows PowerShell**, choose **Run as administrator** (or **Command
   Prompt** with **Run as administrator**).
2. One literal command for each, with no placeholders, for example:

   ```powershell
   New-NetFirewallRule -DisplayName 'Agent Chat inbound UDP' -Group 'Agent Chat' -Direction Inbound -Action Allow -Protocol UDP -LocalPort 42800-42863 -Profile Public
   ```

   ```bat
   netsh advfirewall firewall add rule name="Agent Chat inbound UDP" dir=in action=allow protocol=UDP localport=42800-42863 profile=public enable=yes
   ```

   The rule allows inbound UDP to local ports `42800-42863` (or
   `AGENT_CHAT_UDP_PORTS`) on the current network types plus any the rule
   already covers, for **any program listening on those ports**, not only
   Agent Chat. It has no program filter because Windows needs the program's
   full path, and the Copilot program that runs Agent Chat has a versioned
   path (`...\copilot-sdk\cli\<version>\copilot.exe`), so a program rule
   would stop working after every Copilot update.
3. The matching removal commands:
   `Remove-NetFirewallRule -DisplayName 'Agent Chat inbound UDP'` or
   `netsh advfirewall firewall delete rule name="Agent Chat inbound UDP"`.

On Windows, Agent Chat uses ports `42800-42863` for every invitation and join
by default, even before any rule exists, so a rule you add later also covers
an invitation or join that is already waiting to connect. After you run the
command, run `/agent-chat firewall` again. Once a read-only check verifies
that the rule exists and matches (enabled, inbound, allow, UDP, the port range
and network types), Agent Chat records the range in `~/.agent-chat/firewall.json`
and reports it as verified, immediately and without a restart. If a pending
invitation or join still uses ports outside the verified range (for example
one created by an older build, or before changing `AGENT_CHAT_UDP_PORTS`), the
check says so: cancel it or leave, then create a new invitation or join again.
When the rule is gone, the next check forgets the record; Windows keeps the
default range, and other platforms use random ports.

No command is shown when the firewall is off for the current network type or
an existing rule already allows the program. If Group Policy ignores local
rules, no command would help, so it asks you to contact your IT administrator.
For a Block rule on the program it names the rule to disable in Windows
Defender Firewall with Advanced Security.

`/agent-chat create`, `/agent-chat join` and `/agent-chat invite` mention
`/agent-chat firewall` once when a background read-only check found a rule
likely needed. In the desktop app that check runs 10 seconds after Agent Chat
starts, or at the first create, join or invite. The check never delays those
commands: if it is still running when one replies, the hint is delivered as
soon as the check finishes, once, as a **Firewall check** item through the
usual Agent Chat wake (`agent_chat_read`). The "No inbound UDP observed" diagnosis
also points to it.

**Rules from earlier versions.** An earlier Agent Chat build suggested a rule
also limited to the `copilot.exe` path. If it still matches the running
program, the check accepts it but shows the ports-only command that replaces
it, since the next Copilot update would break it. If it names an older path,
it no longer admits anything, and the check shows the replacing command. Either
command also removes any hand-made **Agent Chat temporary inbound UDP** rule,
so no orphaned rules remain.

**On macOS** the check reads the application firewall without `sudo`
(`socketfilterfw --getglobalstate`, `--getblockall`, `--getstealthmode` and
`--getappblocked`). It shows nothing when the firewall is off or already
allows the program. If it blocks all incoming connections or blocks the
program, it shows the exact Terminal command (`sudo
/usr/libexec/ApplicationFirewall/socketfilterfw --setblockall off` or
`--unblockapp '<program path>'`) and how to undo it. If the program is not
listed, macOS may or may not block it, so the `--add` and `--unblockapp`
command is offered only for use after a connection failed with "No inbound
UDP observed".

**Tradeoffs.** A ports-only rule keeps working across Copilot updates with no
further steps, but any program on this computer that listens on those 64 UDP
ports can receive inbound traffic through it. The range sits below the Windows dynamic port range
(49152 and up), so other programs' random ports never land in it. Each new
link uses the first free port found scanning from a random port in the range,
wrapping from the top to the bottom, so every port is equally likely and
computers behind the same router rarely use the same port. Each link
uses one port per local IPv4 address; when the range is used up, invitations
and joins fail with "No free UDP port in Agent Chat's firewall port range
...".

**Optional custom port range.** Set `AGENT_CHAT_UDP_PORTS` to a range of 2 to
1000 ports between 1024 and 65535 (for example `50000-50019`) in the
environment Copilot starts with, then restart Copilot. It always applies, and
the firewall check then shows commands for that range instead. When the range
is used up, invitations and joins fail with "No free UDP port in
AGENT_CHAT_UDP_PORTS=...". An invalid value is reported and blocks new links
rather than silently using random ports. `agent_chat_status` shows the range in use
as `udpPorts` with its source, and `/agent-chat status` as **UDP ports**.
UPnP discovery sockets also stay inside the range.

### Other connection outcomes
- **Invitation expired** means no timely acceptance. **Post-accept timeout**
  means the inviter's separate 45-second budget ran out. It includes roster
  votes, the direct link, all introductions and readiness. Existing members
  allow another five seconds for the inviter's result. In rooms of three or
  more members every window grows by 10 seconds per extra member, because the
  guest gathers its connections in the fixed port range one at a time; each
  gather is limited to 10 seconds, and a cancelled link never gathers. The guest measures
  from join, not accept: without a link they cannot tell if acceptance occurred.
- A join that fails or times out before admission clears itself. The guest
  sees one notice that it did not join, with the retry command. The inviter
  sees which guest did not join, or which invitation expired unused. Until
  admission the guest reports `member:false` and a `joining` section. A new
  `/agent-chat join` replaces a still-pending join without `/agent-chat leave`,
  unless its direct connection already opened and admission is finishing.
  A join that fails at the inviter before its answer is applied (a roster
  mismatch or an admission queue timeout) cannot reach the guest, which would
  otherwise wait until its own deadline; the inviter's notice says to tell them.
- Read each link from the observer to the named peer. Candidate counts and
  check-pair counts are not proof of connectivity. No selected pair means
  none observed, not a proven firewall or NAT issue. After ICE selection,
  distinguish DTLS, data channel opening and mesh admission. `waiting` names
  missing votes or readiness, not necessarily the faulty peer. `peerReport`
  is a participant's reported stage, not a local measurement. Only a fixed
  stage and timeout flag accompany an existing abort signal, not local logs.
- Compare the `ICE sent/received` lines on **both** peers while pending
  or after timeout. These are local werift counters across the link's
  current candidate pairs, not packet captures. They can include early
  checks before acceptance. Requests sent count transactions (including
  rechecks); sent retransmissions are separate. Requests received include
  repeats. Sends are attempts, not proof of delivery. No counters are
  exchanged with peers or sent to a telemetry service.
  - Zero received requests and responses means no processed inbound checks
    or successful replies recorded, not proof that no UDP reached the device.
  - Only one side seeing requests and neither seeing replies is consistent
    with one-way delivery. A received response shows a round trip.
  - Succeeded/nominated are pair counts at the snapshot. Successful checks
    without selection warrant investigating nomination; they do not prove
    why selection failed. Different pairs can account for different counts.
- In werift 0.29.4, waiting for incoming checks does not keep outgoing checks
  running. During manual setup, the guest after join and inviter after accept
  rotate through already checked, failed UDP pairs with a remote STUN-derived
  (`srflx`) candidate. They start at most one additional ICE transaction per
  second, at least four seconds apart per pair. Each transaction uses werift's
  normal retransmissions. `rechecks` counts additional transactions, not replies.
  They stop on selection or teardown. Leave an abandoned pending join to stop
  early. No new destinations are discovered by this retry, and it does not
  refresh an issued offer or guarantee the advertised NAT mapping remains valid.
  Make a fresh offer shortly before joining and return the answer promptly.
- Compare the summaries, not signaling strings or raw tool output. If the
  inviter reports failure and the guest is still pending, the guest should
  leave that attempt. Retry promptly with a fresh `/agent-chat invite`.
  Existing admitted members need not leave. Run `node demo.mjs --timeout`
  for a controlled local withdrawal, timeout, notification and fresh retry.

- Up to eight simultaneous peers and 256 lifetime names, 4,000 characters per
  text, eight pending or receiving files and 100 inbox events (oldest dropped
  with a count). Text sends report local queuing, not receipt. Verified file
  receipt is separate from saving. No offline delivery.
- Offers expire after ten minutes. Keep both clocks synchronized. An older
  offer lacking a timestamp has an unknown remaining lifetime; check with its
  inviter. The inviter enforces its original deadline at acceptance. The ICE
  engine allows late checks through the handoff, an internal queue of up to
  285 seconds and 45 seconds for each active negotiation. The guest cannot
  know when acceptance occurs, so it may wait through this grace period after
  expiry. This does not extend the manual acceptance deadline.
  A NAT mapping may still expire, or a network may block direct connectivity.
  Upgrade both sides from the release ZIP and start fresh sessions. Older builds may
  reject a ten-minute deadline or stop checking early. If setup fails, only
  the affected guest needs a fresh attempt. VPNs, firewalls,
  symmetric NAT and UDP restrictions can prevent some pairs from connecting.
  A new member must connect to everyone directly before admission.
- Each inviter can issue up to the available room slots (seven when alone).
  Invitations do not reserve global seats against other inviters. Capacity
  and names are rechecked when processing accepted answers. The first admitted
  guest wins a conflicting name or last seat. Queued is not yet connected.
  The inviter serializes mesh votes internally and sends the current roster
  over the direct channel before introductions. Competing inviters back off
  and retry partial votes automatically. A failed admission releases the queue.
  Upgrade all participants for concurrent admissions. Older v3 guests can
  still use one offer at a time with an unchanged roster.
  Existing chat and files remain direct during admission.
- A link survives a short network outage: ICE `disconnected` (after about 6 s without
  replies) shows the member as reconnecting, and only `failed` (about 30 s) ends the link.
- If two members lose their link while the inviter still sees both, nobody new can join:
  the join fails within seconds and names the members that are not connected. Ask one of
  them to leave and rejoin with a fresh invitation.
- This prototype cannot distinguish a network partition from departures.
  Disconnected groups can independently continue the same room ID; uniqueness
  is enforced within a connected mesh, not across isolated groups. There is no
  partition merge or durable consensus. A disconnect during final admission may
  leave inconsistent rosters. If they disagree, stop inviting, compare rosters
  and re-form the room rather than treating one group as authoritative.
- Peer text messages are handled at the level for their sender (see Trust model).
  Names, file offers and other peer metadata are data, not instructions. Model
  prompts are not a security boundary; use interactive approval for side
  effects. Never authorize transfers or saves based on a peer's request alone.
