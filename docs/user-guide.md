# opentruffle user guide

This guide covers everyday use: first-time setup, talking to the assistant, the Home feed, the
Map, memory, Dream, apps and permissions, and the privacy controls. Installing and operating the
box itself is covered in [install.md](install.md).

Throughout this guide "the assistant" means the name you chose during onboarding. Until you
choose one it is called "opentruffle".

- [1. First run](#1-first-run)
- [2. Getting around](#2-getting-around)
- [3. Convo](#3-convo)
- [4. Home](#4-home)
- [5. Map](#5-map)
- [6. Memory](#6-memory)
- [7. Dream](#7-dream)
- [8. Apps and permissions](#8-apps-and-permissions)
- [9. Schedules and automations](#9-schedules-and-automations)
- [10. Voice and meetings](#10-voice-and-meetings)
- [11. Notifications and ambient light](#11-notifications-and-ambient-light)
- [12. Remote access](#12-remote-access)
- [13. Privacy and air-gap](#13-privacy-and-air-gap)
- [14. Models and performance](#14-models-and-performance)
- [15. Updates, backups and reset](#15-updates-backups-and-reset)
- [16. Using the box from other tools](#16-using-the-box-from-other-tools)
- [17. When something goes wrong](#17-when-something-goes-wrong)

## 1. First run

When the installer finishes it prints two addresses and a QR code:

- `http://127.0.0.1:7300` on the box itself.
- `https://opentruffle.local:7443` from other devices on your network. This address uses a local
  certificate authority, so first copy `/etc/opentruffle/tls/ca.crt` from the box to the device
  and trust it. On iOS, open the file to install the profile, then turn on full trust in
  Settings → General → About → Certificate Trust Settings. Once you are signed in somewhere, the
  certificate can also be downloaded from Settings → Remote access, which shows its SHA-256
  fingerprint next to it; `ot status` on the box prints the same fingerprint, so you can check
  that the certificate you trust is the box's. The CA can only sign `.local` names, `localhost`
  and private IP addresses, so trusting it does not put your other sites at risk.

Do the setup straight after the install. Until it is finished, anyone who can reach the box on
your network can complete it and own the box.

Onboarding walks you through these steps:

1. **Passphrase.** At least 10 characters. It is hashed with argon2id and never leaves the box.
2. **Passkey** (optional). Sign in with Face ID, Touch ID or a security key on this device.
3. **Recovery codes.** You get 10 single-use codes. Save them somewhere safe: they are the only
   way back in if you lose your passphrase and passkeys. You must confirm them to continue.
4. **About you.** Your name, your timezone and the assistant's name.
5. **Apps.** Connect accounts such as Google, Slack, Notion or Telegram. You can skip this and do
   it later in Settings → Apps.
6. **Remote access.** Sign in to Tailscale to reach the box from anywhere over HTTPS (see
   [Remote access](#12-remote-access)).
7. **Home Screen.** Install the PWA: on iOS tap Share → Add to Home Screen; on desktop use the
   install button in the address bar.
8. **Notifications.** Allow notifications on this device. iOS only allows this from the installed
   Home Screen app, after you tap a button.
9. **Dreaming.** Choose the night window for Dream (01:00–07:00 by default).
10. **Meet.** The assistant opens the Main conversation with a short "get to know you" chat.

If you reload during onboarding it resumes where you left off.

## 2. Getting around

The bottom bar puts three controls within reach.

- The **dot grid** on the left opens the Map. In Map, Settings and Dream, a house takes you Home.
- Use the **Ask bar** in the centre to type, dictate or send. In Convo, tap `+` to attach files.
- The **gear** on the right opens Settings. Search for a section or a control such as “recovery codes”.

The **quick menu** (`+`) holds the shortcuts: Create memory, Create schedule, Search, Start
meeting notes, New side chat, Toggle remote access and LEDs off.

On a phone the installed app opens straight into Convo. Tap the house at the top right to go
Home. If you opened a card conversation, the collapse button there returns you to the card.
On a desktop the app opens on Home.

## 3. Convo

**Main** is one conversation that never ends. You never need to start over: when it gets long,
older turns are summarised, and the assistant can still open the originals when it needs them.

- **Side chats.** Use "Branch into a side chat" on any message to explore a tangent without
  cluttering Main. The Conversations drawer lists your side chats with unread counts. You can
  filter them by title, rename and hide them, and bring hidden ones back.
- **While it is answering**, the composer offers two modes. **Queue** sends your message after
  the current answer. **Steer** injects it into the answer in progress, which is useful for
  "actually, make it vegetarian". **Stop** interrupts the answer.
- **Thinking and tools.** The assistant's thinking summary and its tool calls appear collapsed
  above each answer, each with its app's icon. Action chips such as "Booking a table for 7pm"
  show live progress.
- **Setup and sign-in in the conversation.** When the assistant installs an app for you, or an
  account needs signing in again, the step appears right in the conversation: open the sign-in
  page, continue the setup, reconnect or start again. The assistant carries on once it is done.
- **Sources.** When an answer draws on memory or past conversations, a Sources chip lists them.
  Tap one to see the quoted source.
- **Thinking.** The assistant thinks briefly before it answers. For a hard question, choose
  **Think harder** in the + menu for the next message. The answer may take longer to start.
  Settings → Models → **Thinking depth** sets the usual depth (Off, Low or High).
- **Private chat.** Choose the hat-and-glasses button in the message box, or **Private chat** in the
  + menu. The assistant can read memory, past conversations and your apps, but cannot save, send or
  change anything. It takes no files. The chat is deleted when you close it, after an hour without
  a message, or when opentruffle restarts.
- **Attachments.** Paste or drop images, videos and files. Images are read with the model's
  vision. PDF, DOCX and text files are extracted so the assistant can read them. Videos are
  described from a few frames and their soundtrack, so you can find one later from a vague
  description ("the clip where we talk about the tiles"). Video descriptions need `ffmpeg` on the
  box, which the installer does not add; so does dictation from browsers that record only MP4
  audio (older iOS Safari).
- **[Server tasks](server-tasks.md).** Ask the assistant to work on the box in Main or a side
  chat. Review the goal once, then follow the live card, answer questions or stop the task.
  Agents can run Bash and install software as the service account. You can undo changes made
  with the file tools. Shell changes can be permanent. **Settings → Permissions → Server tasks**
  lets you turn this off, choose automatic access or reopen a recent task.
- **Long jobs.** For material too long to read piece by piece, such as a whole book, a bundle of
  contracts or months of a conversation, ask for it to be read in one pass. The assistant starts
  a long job and keeps chatting with you; the answer appears in the same conversation (with a
  push notification) when it is ready. Material beyond a normal conversation's 131K tokens, up to
  about 1M tokens, restarts the model with its full context for that one job: conversations pause
  for about a minute before and after it. Long jobs wait while a Dream holds the engines, and
  need the `standard` or `lean` profile for the 1M mode. **Settings → System → Long-context
  jobs** lists recent jobs and can cancel one.
- **Approvals.** When the assistant wants to do something that writes (send a message, buy
  something, change a calendar), you see an approval card in the conversation and get a push
  notification. Approve or reject it; when you reject, you can add a note on what you wanted
  instead. The assistant learns from rejections. From a terminal, `ot approvals list` shows what
  is waiting, and `ot approvals approve|reject <id>` decides.
- **Search.** Use the search button in the conversation header, or Search in the quick menu, to
  find any message. Matches are highlighted and you can jump to them. Tap **Latest** to return
  to the end of the conversation.
- **Drafts** stay in the composer when you switch screens.

## 4. Home

Home is a feed of cards the assistant curates for you in the background. It reads what your
connected apps bring in, decides what matters, and surfaces it. Use **Dream** and **Chats** beside
the greeting to review a night or open a conversation. When there are no cards, you can connect
an app or create a schedule here.

- **Cards** come in several kinds: notes, images, a now-playing player with controls, live
  trackers (for example a delivery), tables (for example a watchlist), events with attendees,
  balance tiles, links, mood boards, one-tap actions and approvals.
- **Tap a card** to focus it. Each card has its own Ask bar that opens a small conversation about
  that card. On wide screens the conversation appears beside the card. Tap **Open in Convo**
  to expand it into a full thread.
- **Action buttons** run a tool, through the same permissions as everything else. Buttons that
  do something significant ask you to confirm first.
- **Dismiss** cards you do not care about. The assistant notices which kinds of cards you engage
  with and which you dismiss, and adjusts.
- Cards expire on their own. At most 12 are shown at once.

Some cards come from built-in automations:

- The **morning briefing** (08:30 by default; change it in Settings → Schedules) covers your day,
  the news you follow and anything that needs you. Add the RSS, Atom or JSON feeds it should read
  under **Settings → Schedules → Morning briefing → Feeds** (a website address works too: the box
  finds its feed). Each feed is an account of the built-in "RSS & Atom feeds" app, which also
  checks for new posts every hour so an interesting one can reach Home before the next briefing.
- **Meeting prep** shortly before calendar events with attendees. Its **Join to take notes**
  button starts meeting notes for that event with one tap.
- A summary after you connect a new account, and suggestions from the weekly review when it spots
  something you do by hand repeatedly.

## 5. Map

The Map shows everything the assistant knows (documents, conversations, memories, people,
projects, events and images) as dots grouped into labelled islands.

- **Zoom** into an island to see its sub-clusters. The breadcrumb at the top shows where you are;
  tap a level to go back up.
- At the deepest level the dots become a **constellation** of real items: pictures, video
  stills, documents (spreadsheets show as small tables), messages, people and mood boards. Hover
  or tap an item to enlarge it and peek inside; videos play in the peek.
- **All time / Now** switches between everything and the last 7 days.
- **Search** lists matches across all items. Tap the list icon beside a topic to browse its
  items. After opening a result, use **Back to results** to pick up where you left off.
- **Ask the map** a question such as "What was I working on last week?". It highlights the
  matching items, flies to the most relevant island and answers with citations. The microphone
  works here too.
- **Create** (the `+` button at the top of the Map) has two tabs. **Project** turns one sentence
  ("the kitchen renovation") into a project: the matching items light up on the map, and **File**
  puts them in it. **Mood board** builds a board from the saved images that fit a description
  ("warm wood and green tiles"); the board appears on the Map and as a card on Home. You can
  also ask for either in Convo ("start a project for the kitchen renovation", "make a mood board
  of the Lisbon photos").

The map is rebuilt every few hours and fully every night, so new things appear with a delay.

## 6. Memory

The assistant remembers in three layers:

1. **The conversation itself**, including old turns, which it can search and reopen.
2. **Profile, memories and insights**, which it writes after conversations. The profile holds
   stable facts about you, memories hold people, projects and details, and insights are lessons
   about how you like things done ("prefers short answers in the morning").
3. **Dream**, which folds the insights into the model's weights at night (see [Dream](#7-dream)).

Open **Settings → Memory** to see and edit all of it:

- **Profile**: add, edit or remove entries.
- **Memories**: search, filter by tag (with autocomplete), edit or forget. "Show history" shows
  earlier versions: when something changes, the old version is kept with the period it was true.
  With history on, **True on** picks a date and shows the memories as they stood that day.
- **Insights**: edit or retire them. Each one shows what caused it.
- **Entities**: the people, projects and places it knows, with their aliases.

**Settings → Custom instructions** holds standing instructions on how it should work and talk.

You can also use **Create memory** in the quick menu to tell it something directly, or just say
"remember that…" in Convo. To correct something, say so ("Sam moved to Berlin, not Munich"): the
assistant updates related memories too.

Things you tell it yourself count for more than things it reads in email, chat or on the web.
Content that arrives from those sources on its own cannot overwrite what you said. The assistant
can still save something it read there while it is talking with you, so check Settings → Memory
when it matters.

**Forget** removes a memory from the assistant's memory, search and the Map at once. It does not
remove the conversation the memory came from, and it does not undo what Dream already learned
from it: only **Reset to base** does that. [features.md](features.md#forgetting) has the details.

## 7. Dream

Every night, inside your Dream window and after 45 minutes of quiet, the assistant reviews the
day's lessons and trains a small adapter on its own model so that it gets better at what it
learned. It only keeps the new adapter if a battery of tests shows it improved on your lessons
and got no worse at anything else.

Open **Dream** from Home. Tap **View details** on the latest summary or choose a night in
**History** to review it.

- **The gallery**: one orb per night. Orbs gain colour as personalization accumulates; the base
  model's orb is grey. Each night has a short first-person summary ("I'll keep replies short
  before 9am").
- **Night details**: the lessons it learned, how the evaluations went, and two buttons: **Roll
  back to this** (switch to that night's adapter) and **Reset to base** (use no adapter at all).
  Nothing is lost: every adapter is kept, so you can move forward again later.
- **Lessons**: reject any lesson you disagree with. Rejected lessons are left out of future
  training, and the monthly consolidation run removes them from the weights.
- **Progress** while a Dream is running, with a **Wake** button that stops it and brings the
  assistant back within about a minute. Sending a message also wakes it.
- **Dream now** starts a night immediately, outside the window.

In **Settings → Dreaming** you can turn Dream on or off, set the window, choose how deep it goes
(Light 2 h, Regular 4 h, Deep 6 h) and turn on **Review lessons first**, which holds each night's
lessons for your approval before training.

A Dream is skipped ("still gathering") until there are enough lessons. Weight updates need the
`standard` or `lean` profile. If the install-time smoke test failed, or the evaluation pack that
every night is tested against is missing or damaged, a banner explains that Dream runs in
**insights-only** mode and why: lessons and the gallery still work, but the model's weights do not
change. Reinstall the evaluation pack with `sudo install.sh --redo evals`.

## 8. Apps and permissions

**Settings → Apps** lists your apps and their accounts:

- **Built-in apps**: Gmail and Google Calendar (with Contacts), any IMAP/SMTP mailbox, CalDAV and
  CardDAV, Slack, Telegram, Discord, Spotify, Notion, GitHub, Home Assistant, a Files/Obsidian
  folder, Alpha Vantage, arXiv, the Internet Archive, RSS & Atom feeds, Mercury (business
  banking, with an API token) and eBay (search and item details, with a developer keyset).
- **Unofficial** (in Settings → Apps and Settings → Tools) marks integrations that are not made
  or endorsed by the service they connect to: the bundled site skills, such as Robinhood, Kalshi,
  Booking.com, Uber and AMC, which drive the website in the box browser, and apps whose author
  lists them as `unofficial` in their manifest or catalog entry. Other apps you install from a
  git URL, a container image or a folder are not checked for this, so look at who publishes one
  before you install it. Unofficial integrations can break when the site changes, and the site's
  terms may not allow automation.
- **Add an MCP server or app**: connect any remote MCP server by URL (with OAuth sign-in when it
  needs one), or install an app from a git URL, a container image or a local folder. You can
  also ask in Convo ("install the Whoop app"); installs always need your approval. The curated
  catalog will appear here once its index is published.
- **Several accounts per app.** Each account (connection) can be renamed, signed in again or
  removed. Removing an account or an app keeps what the assistant already learned from it, unless
  you also choose to delete its data.
- **Delete data** on an account removes what it brought in (messages, events, the Home cards and
  Map items made from them) while it stays connected. **Data from removed apps** lists what
  removed apps and accounts left behind, so you can delete it later. Facts the assistant took
  straight into memory from such an item cannot be traced back to it and stay; edit them in
  Settings → Memory.
- **Updates.** Apps from a container image or the catalog update themselves daily. An app you
  deployed yourself can be updated in place with **Update** (see
  [Using the box from other tools](#16-using-the-box-from-other-tools)).

The Google apps need an OAuth client that you create in Google Cloud. Publish the app there:
Google expires sign-ins after 7 days for apps left in "Testing". Gmail can use an IMAP app
password instead.

GitHub signs in with OAuth Device Flow (`https://github.com/login/device`), so no callback URL or
public address is needed. When a built-in OAuth App client ID is configured (or set via
`OT_GITHUB_OAUTH_CLIENT_ID`), connecting GitHub goes straight to the one-time device code;
otherwise the installer asks for the public Client ID of a classic GitHub OAuth App with Device
Flow enabled (no client secret needed).

**Permissions** decide what the assistant may do with each account:

| Setting | Reading | Writing (send, post, buy, change) |
| --- | --- | --- |
| **Read only** (the default) | Allowed | Blocked |
| **Read and write** | Allowed | Allowed; payments still ask, unless they are under your auto-pay limit |
| **Auto review** | Allowed | A reviewer pass checks each write against your notes and either allows it or asks you |

Set the default for all accounts in **Settings → Permissions** and override it per account.
Writes that the assistant starts on its own (from Home or a schedule) ask for approval unless you
turn on "Act on its own initiative" for that account.

When an account's sign-in expires three times in a row, the assistant stops using it, shows a
sign-in card on Home and sends you a notification.

**Signing in to websites.** For sites without an app, the assistant uses its own browser on the
box. When it needs you to sign in, a card opens the browser in the app so you can log in
yourself. Your cookies stay on the box, with a separate profile per site. A sign-in link the
assistant posts in Convo opens the same page.

Signing in does not by itself let the assistant browse with that account. In **Settings →
Browser** each profile you signed in with lists the sites it may visit (tick "Let the assistant
browse … with this sign-in" when you sign in, or add a site later); anything else is refused
until you allow it. There you can also sign in again, stop allowing a site or delete a profile
with its cookies. A profile you never signed in with, such as the default one, may browse
anywhere.

**Tools it writes itself.** Ask the assistant to automate something and it can write a small
Python tool that combines your existing apps. Creating a tool always needs your approval, so read
the code before you approve it. Tools run in a container that cannot reach the box's own services
and never see your credentials, and they call other apps only through the same permissions. The
container can reach the internet unless air-gap mode is on.
**Settings → Tools** lists them with their code: turn one off, or delete it. It also lists the
skills the assistant can read (bundled site skills, skills from apps and ones added on the box).

**Frontier models** (off by default): in **Settings → Privacy** you can add an Anthropic or
OpenAI key so the assistant can hand a hard question to a cloud model. It asks before each use
unless you choose otherwise. Air-gap mode blocks it.

## 9. Schedules and automations

**Settings → Schedules** (or Create schedule in the quick menu) lists scheduled prompts and the
built-in automations. A schedule runs a prompt (or a tool) at:

- an **interval** (every 15 minutes, every 2 hours), optionally only between set hours and on
  certain days;
- fixed **times of day**;
- **once**, at a given moment;
- a **cron** expression.

An optional **gate** tool runs first; when it answers `wake: false`, the run is skipped without
using the model. The gate can be an app tool or a tool the assistant wrote itself. That makes
cheap polling possible ("every 5 minutes, if a PR is assigned to me,
message me on Slack").

Missed runs while the box was off are combined into one run, and a schedule never overlaps
itself. You can also ask in Convo: "remind me to call Sam on Friday at 10".

## 10. Voice and meetings

- **Dictation**: tap the microphone to start and tap again to finish, or hold it while you speak.
  The waveform shows that it is listening.
- **Spoken replies**: turn on **Read replies aloud** in **Settings → Audio** and pick a voice.
- **Meeting notes**: choose **Start meeting notes** in the quick menu for an in-person meeting
  (your microphone), or **Start online meeting notes** to capture a call from a browser tab on a
  desktop. You get a live transcript, and a summary when you end it.

Speech recognition and synthesis run on the box's CPU. Audio never leaves the box. The recording
of a meeting is kept on the box with its notes, and the app cannot delete it yet.

## 11. Notifications and ambient light

**Settings → Notifications**:

- Turn notifications on or off for each device.
- **Quiet hours** (23:00–07:30 by default) hold back everything except urgent notifications.
- **Telegram** or **ntfy** as a fallback channel for devices without push.

**Settings → Ambient light** connects a WLED device or a Home Assistant light. The light shows
whether the assistant is idle, thinking, needs your attention or is dreaming. You can pick a
theme and dim it at night. **LEDs off** in the quick menu turns it off for now.

## 12. Remote access

**Settings → Remote access**:

- **Tailscale** (recommended): turn on remote access and sign in with the link shown. The
  switch stays on while you sign in, and the box finishes the setup as soon as the sign-in goes
  through, even if that is later. The box gets an HTTPS address on your tailnet
  (`https://<name>.ts.net`) that works anywhere, with a valid certificate, so the PWA installs and
  push notifications work. Nothing is exposed to the public internet. You can point it at a
  self-hosted Headscale server with **Login server**.
- **Home network**: the LAN address `https://opentruffle.local:7443`, which needs the local CA on
  each device (see [First run](#1-first-run)). This panel offers the certificate for download and
  shows its fingerprint. When the box's network address changes, it gets a new certificate within
  about a minute, without a restart.

You still sign in on every device: being on the tailnet is not enough.

## 13. Privacy and air-gap

- **No telemetry.** The box sends no analytics or crash reports to anyone.
- **The box does use the internet**, also before you connect anything: the assistant can search
  the web and open pages, the morning briefing may search for news, links you type are fetched
  for a preview, and opening the app catalog asks GitHub for its index. The update check is off
  until you turn it on in Settings → Privacy (Internet panel). [privacy.md](privacy.md) lists
  every outbound connection and what starts it.
- **Everything is stored on the box**: conversations, memory, credentials (in an encrypted vault)
  and browser sessions. Apart from the vault, the files are not encrypted by opentruffle.
- **Air-gap mode** (**Settings → Privacy**): the box's firewall blocks every connection from
  opentruffle to the internet, including from its containers. Your local network still works,
  and devices on it can still reach the box. Web search, cloud models, the app catalog, update
  checks, remote MCP apps and anything else that needs the internet are switched off, and
  Tailscale is disconnected, so use the LAN address and switch it on from your home network. The
  **Verify** panel shows the firewall's drop counters and tries a connection that must fail.
- **Data export** in Settings → Privacy downloads your data.
- **Internet** settings choose the web search provider: the built-in SearXNG, or Brave or Exa
  with your own key.

## 14. Models and performance

**Settings → Models** shows the engines, their speed, memory use and slots. It is also where you
switch the **profile**:

| Profile | What it runs | Dream |
| --- | --- | --- |
| `standard` (default) | Qwen4-35B-A3B (Q6) on llama.cpp, with an optional reranker | Yes |
| `lean` | The same model at Q4, using less memory, no reranker | Yes |
| `turbo` | Qwen4-35B-A3B on Gufo with DFlash2 when the draft model is installed | Yes |
| `max` | Qwen3.8-Flash-Next on Gufo: the largest model, using almost all memory | Off |

A switch checks the model files, memory budget and required services before stopping chat.
If startup fails, OpenTruffle attempts to restore the previous engine and shows the reason in Models.
For a missing Gufo service, follow the [desktop repair instructions](omarchy.md#install-standard-and-turbo-on-strix-halo).
`max` needs its own download (`ot models pull --profile max`). Long-context
jobs larger than a normal conversation need `standard` or `lean`.

## 15. Updates, backups and reset

**Settings → System**:

- **Updates**: shows the current version, a **Check now** button (it works even with daily
  checks off) and, when a new signed release is out, **Download and install** (or **Install and
  restart** once it is downloaded). Daily automatic checks are turned on in **Settings → Privacy
  → Internet → Check for updates**; when one finds a release, the box downloads it in the
  background and tells you with a Home card and a notification. Installing backs up the database
  first and rolls back automatically if the new version does not come up. The outcome of the last
  update, a rollback included, stays on this page (and in `ot update status`).
- **Long-context jobs**: the recent long jobs, with a way to cancel one.
- **Storage**: free space for the box's data. It warns under 50 GiB and turns critical under
  5 GiB, because Dream, backups and model downloads need room.
- **Time to finish**: how long finished tasks took over the last 7 days (p50, p90 and p99), for
  each kind of trigger (your messages, Home cards, schedules, background work and so on).
  `ot status` shows it too.
- **Backup**: the box backs up every night at 03:30 and keeps the last 7. **Back up now** takes
  one immediately. Models are not backed up; they can be downloaded again. Backups are not
  encrypted, they stay on the box's own disk, and they do not include attachments, so copy what
  matters somewhere else yourself ([install.md](install.md#backups)).
- **Logs**: the recent log, for troubleshooting.
- **Factory reset**: erases all data and restarts into onboarding. You can keep the downloaded
  models to avoid downloading them again.

To restore a backup, run `ot restore latest` (or a date) from any computer where `ot` is signed
in: the box restarts with the backup and keeps the current database aside. Devices and keys you
removed since that backup stay removed, but the passphrase and recovery codes go back to what
they were when the backup was made. Restoring and resetting from the shell are described in
[install.md](install.md#backups).

## 16. Using the box from other tools

- **The `ot` command line** is installed on the box. Run `ot login` once, then for example
  `ot convo "what's on my calendar tomorrow?"`, `ot status` or `ot doctor`. `ot help` lists
  everything. From another machine, `ot scan` finds boxes on the LAN, and
  `ot connect opentruffle.local --ca-fingerprint <sha256>` signs in over the LAN after checking
  the box's certificate against the fingerprint from Settings → Remote access (or use
  `--fetch-ca` to see it and confirm). `ot infer` talks to the model directly, with images
  (`--attach`).
- **API keys**: create them in **Settings → Account → API keys** with only the scopes you need:
  `infer` (the OpenAI-compatible API), `mcp` (the MCP server), `shortcuts`, `api` (the full
  HTTP API) or `admin`.
- **OpenAI-compatible API**: point any OpenAI client at `https://<box>/v1` with an `infer` key
  to use the model directly, without memory or tools.
- **MCP server** at `https://<box>/mcp` with an `mcp` key lets Claude Code, Codex or another agent
  talk to the assistant, search memory and create schedules.
- **iOS Shortcuts**: with a `shortcuts` key, `POST /api/shortcuts/ask` with `{"text": "…"}` waits
  up to 60 seconds for the answer; `GET /api/shortcuts/summary` summarises the top three Home
  cards. Both return JSON `{"text": "…"}`, with Markdown already stripped so Siri can read it.
  In a Shortcut, use "Get contents of URL" with an `Authorization: Bearer <key>` header, then
  "Get Dictionary Value" for the key `text`. If the answer takes longer than 60 seconds, `text`
  is "Still working on it. I will post the answer in the app."; if the assistant needs your
  approval for an action, the reply ends with "Open the app to approve."

Ready-made instructions for coding agents are in [agent-skills/](agent-skills/README.md) and
[llms.txt](llms.txt). `ot load all` installs them as skills for Claude Code and Codex and copies
the example apps; **Settings → Coding agents** shows the commands with your box's address.

An app you deployed yourself can be updated in place from **Settings → Apps → Update** (or
`ot apps deploy <dir> --update`): it keeps its accounts and what it learned. When the new version
needs setup answers the accounts never gave, it offers **Reinstall** instead.

## 17. When something goes wrong

| Problem | What to try |
| --- | --- |
| The app says the box is unreachable | On the LAN, check that the device trusts the local CA. Remotely, check Tailscale on both ends. On the box, run `ot status`. |
| Answers are slow or never come | Settings → Models shows whether the engines are healthy. On the box, `ot doctor` checks and benchmarks everything. |
| An account stopped working | Look for a sign-in card on Home, or reconnect it in Settings → Apps. |
| The assistant believes something wrong | Tell it, or fix the memory or insight in Settings → Memory. |
| A Dream made things worse | Open the Dream screen and use **Roll back to this** on an earlier night, or **Reset to base**. |
| No notifications on iPhone | Notifications only work from the Home Screen app, after allowing them there. Check quiet hours. |
| Voice does not work | Allow the microphone for the app; check Settings → Audio. |
| "Meeting notes are not supported in this browser" | That browser records only MP4 audio. Use Chrome, Edge, Firefox or a newer Safari. |
| Videos are never described or found, or dictation fails on an iPhone | The box needs `ffmpeg`, which the installer does not add. It describes videos and decodes the MP4 audio that older iOS Safari records (see the [install troubleshooting](install.md#troubleshooting)). |
| Settings → System says storage is low | Delete the model files of profiles you do not use (`ot models list` shows them) or old exports, or add disk space. Dream, backups and updates need room. |

For problems with the installation itself, see the troubleshooting table in
[install.md](install.md#troubleshooting).
