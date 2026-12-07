# truffle-site

I read the whole truffle.net site. That covers the homepage with its FAQ, specs and buy panel (including the CMS/RSC payload behind it), the journal index and archives, and the only journal post, "Continuous Learning On Truffle" (Dec 3, 2026). It also covers Terms of Service, Privacy Policy, Returns and Warranty, the Recycling page, the user-guide PDF, the sitemap and robots.txt, and the Symphony download redirects. I also found an undocumented developer docs site, docs.truffle.net, which is not linked from truffle.net but is listed in its llms.txt. I read it in full: SDK, CLI, Convo, apps, accounts, inference API, install steps and weekly release notes from Apr to Nov 2026. I extracted frames from the four homepage UI demo videos (Home, Convo, Map, Dream) and read the on-screen text. Web searches found only secondary coverage (glitchwire, explainx, lapaasvoice, remio, cloudmagazin), which adds nothing authoritative and contradicts itself on price ($1,299 / $1,999 / $2,000).

Product names:
- Company: Deepshard, Inc., 519 Santa Clara Ave, Venice CA.
- Device: Truffle¹ / Truffle-1, sometimes "Truffle One".
- Desktop app: "Symphony", for macOS Intel/ARM, Windows and Linux, v2.0.132.
- iOS app: "Radiance", via TestFlight.
- Legal pages call the apps "Truffle Desktop" and "Truffle Mobile".
- Tray quick window: "Conductor".
- Developer CLI/SDK: "truffile" (pip).

Main surfaces: Home (proactive interactive cards), Convo (one never-ending Main thread plus side threads), Context map (a zoomable semantic cluster map of everything Truffle knows) and Dream (a gallery of overnight weight-update "dreams", each a short first-person summary). Underneath: an always-on proactive agent fed by background apps; a 3-layer learning system (context compaction, then user profile, memories and behavioral insights, then nightly on-device LoRA-style self-distillation with eval-gated adapter promotion and rollback); MCP-based foreground apps with per-account Read only / Read and write / Auto review permissions; a cloud Browser Use; remote access via a pass-through relay; and an OpenAI-compatible local inference API.

## Product positioning / headline claims

Title: "Truffle¹ — A computer shaped by you". Meta description: "Meet Truffle¹, a personal computer that runs your AI entirely on-device, connects to your apps, and learns your world." Section header: "A new kind of personal computer". Company X tagline (third-party quotes): "every night it dreams, training its own model on your day." Footer: © Deepshard, Inc.

Source: https://truffle.net/

## HOME view: what the homepage says

Home tab caption: "Truffle is on 24/7, proactively surfacing messages about your priorities, interests, and ways it can help." Demo video file: 01-home-cycle-2026-11-30-60fps.mov. The UI is a soft grey gradient canvas of floating, staggered cards that cycle in and out in sets. The bottom bar has a center "Ask Truffle" prompt, a bottom-left dot-grid icon (switches to Context map; in Map view this icon becomes a house that returns Home) and a bottom-right settings icon. In the empty state only the "Ask Truffle" bar is visible.

Source: https://truffle.net/ (highlight-home, Mux video jpz49vc2…)

## HOME cards: exact examples shown (proactive, cross-app)

Card set 1:
- eBay: "The Myth of Sisyphus, Albert Camus — You said you wanted a copy. I found a used one on eBay for $5.42."
- Posh: "Algorhythm LA, Welcome.jpeg · on Posh — Welcome.jpeg moved Algorhythm from Friday to Saturday. Same venue, same lineup." Includes a sub-panel: "Algorhythm · doors at 9 PM / Sat, Apr 4 (Fri, Apr 3 struck through) / Their email this morning".
- Spotify: a now-playing card (Exit Music (For a Film), Radiohead) with prev/pause/next controls and a progress bar.
- Uber Eats: a live map with driver "Brion S.", "10 min left", Order #D6691, progress bar, "Your order is on the way — Ralphs to 519 Santa Clara Ave, Venice".
- California State Parks: "Get your California Boater Card — I found weekend options on California's approved boating course list."
- Robinhood: "Your Robinhood watchlist — NVIDIA closed $1.08 above your price alert. The other two are still a little further off." Includes a table of Ticker / Last close / Your alert: NVDA 149.08/148.00, AAPL 217.40/210.00, AMD 132.85/125.00.

Card set 2:
- Slack: "Evino sent a video of [Slack] the new packaging."
- Music player: "Modal Soul — Nujabes feat. Uyama Hiroto".
- Calendar: "Tanay on the check-ins — Innate 2.0 · daily 10:30 PM — He's the only renderer, and he's on none of the daily check-ins through the render window." Includes an "On the series" attendee row with avatars (Udhbav, Vignesh, Axel, You, +Tanay add button).
- Bills: "Your $874.99 rent and utilities [app icon] are due Nov 1."
- Tumblr: an image card captioned "I went through all your Tumblr likes and catalogued them."
- Booking.com: "Ethan's hotel is booked for the 16th–28th."
- Lyft + Gmail: "Lyft refund — Lyft refunded October but not September. The October credit should show by about Oct 28–30." Sub-tiles: October $31.50 back / September Denied.
- Calendar: "The Future Unit sync is on for Friday. Your agenda is ready."
- Mercury: "Your Mercury balance is $451,068.58, $27,350 of it in savings."
- Onboarding-style card: "I've been getting to know you from Gmail, Slack and Notion."

Card set 3:
- Erewhon: "Got your morning coffee ready — For pick up at 585 Venice Blvd" with product "Cafe Latte, Large, whole milk, $5.75" and a black "Order it" button. This card enlarges/focuses when interacted with.
- AMC: "Ordered those tickets for Dune: Part Three" with a ticket thumbnail.
- Spotify: player for "Aminals — Baths".
- Mercury: "The Nuova wire just landed. $12,460 • Came in at 7:46 AM" with tiles "+$12,460.00 Total balance $52,640.00" and "Invoice 1042, Nuova · paid in full".
- Google Meet/Calendar: "Truffle's launch video prep 9:00–9:30 AM — You'll be choosing which product shots to use in the video." Attached files: "Launch review (Markdown)" and "Product shots (PDF)".
- Image card: "A new James Turrell exhibition opened at Almine Rech New York".

Source: Frames extracted from Home demo video on https://truffle.net/

## HOME: interactive cards and talk-to-card (release notes)

Oct 23, 2026 (Symphony): "Talk to your cards on Home. Every card now has its own Ask Truffle bar, so you can reply, follow up, or ask Truffle to take action without opening a new chat." Nov 5, 2026: "Interactive cards on Home. Control your music, track an Uber order, and interact with apps directly from your Home screen." Sep 23, 2026: "A new onboarding, a new Home screen, and a revamped Convo." The journal post says the harness must "curate Home" and refers to "ephemeral cards".

Source: https://docs.truffle.net/release-notes/index ; https://truffle.net/journal/continuous-learning-on-truffle

## CONVO view: homepage claim and demo

Caption: "Revisit a thought from months ago without starting a new chat: Truffle remembers the context." Demo file: 04-donnas-voice-follow-up-2026-11-30-60fps.mov.

What the demo shows:
- A single continuous conversation. The previous Truffle message is visible at the top ("For sure, I'll ask Gokul and Gabriel for their latest designs"), followed by a timestamp "Today 9:52 AM".
- The user asks: "What was that spot I went to with Dylan last year? It had that really good vodka sauce."
- Truffle streams its answer: "That was Donna's, in Echo Park." It quotes the source message "donna's tonight? their vodka pasta is killer", attributed "iMessage with [avatar] Dylan · May 14th, 2025".
- It shows a rich link card with an image ("Reviews of Donna's", Yelp icon) and a "Sources" chip with stacked app icons.
- The user then switches to voice: the input becomes an animated waveform with a send (up-arrow) button, and the background gradient shifts from peach to pink to violet while listening. The user says: "Yeah, that's the one. Book a table for two tomorrow at seven."
- Truffle replies "Got it." with an inline action/status chip: "[app icon] Booking a table for 7pm".
- The bottom bar has a "+ Ask Truffle" composer with a "+" attach control and a mic icon. A collapse/minimize icon sits top-right.

Source: https://truffle.net/ (highlight-convo, Mux video 02PEnqKJ…)

## CONVO architecture: one never-ending conversation, Main and side threads

Journal: the harness must "maintain one continuous and never-ending conversation with the user" and handle "infinite conversation".

SDK docs: "Convo connects to the authenticated user's stateful on-device agent. Main is thread `0`; user conversations otherwise live in side threads." System and Bulletin threads (including thread -1) are hidden from users.

Thread features:
- Durable per-thread history, titles and rename.
- Interrupt.
- Local hide/restore (never a server delete).
- Unread counts: thread JSON includes unread_count, has_unread, last_read_node_id, latest_node_id and thread_kind "NODE".
- Statuses: ok / error / interaction_required / interrupted / timeout / fence_lost. Setup, OAuth and action nodes set pending_user_response.

Other notes:
- Radiance (Sep 28): "Introducing Side chats: branch off any message without losing your place."
- Convo replaced the legacy "Chat"/"Task" backend on Aug 10, 2026 (one-way cutover).
- Convo has no per-thread app allowlist. The agent discovers and routes to any installed tool.

Source: https://docs.truffle.net/sdk/convo ; https://docs.truffle.net/sdk/convo-automation ; journal

## CONVO UX features (release notes)

- Queue messages and steer the model mid-conversation (May 11).
- Response streaming (Jul 11, Jul 28).
- Paste files or images from the clipboard into the prompt bar.
- Prompt bar drafts persist across screens.
- Convo search highlights matching text.
- File and link previews.
- Quoted replies, threads, timestamps, and attachments shown under messages.
- Reject/approve an action (Apr 19).
- Dictation in Symphony (Sep 23) and on iOS ("tap or hold to talk", Sep 28).
- Upload images and use vision (Apr 19).
- File upload for documents (announced Apr 19).
- Ask Truffle to install apps directly from Convo; every app except VNC can be installed this way (Aug 1).
- Thinking summaries and tool calls shown inline above the response.

Source: https://docs.truffle.net/release-notes/index

## MAP / Context map view

Homepage caption: "Your digital world, organized by Truffle. Explore it all in one place using nothing but language." Demo file: 02-context-map-explore-project-2026-11-30-60fps.mov.

What the demo shows:
- A field of thousands of dots (each a piece of context) animates into labeled clusters: "Social media likes", "Welcome company projects", "Truffle product", "Personal life", "Tech & research", "Aesthetic inspo", "Arena Room".
- Zooming into "Welcome company projects" shows sub-clusters: Visual treatments, Editorial deliveries, Casting, Shot lists, Archive, Welcome Fall Campaign, Welcome Winter Campaign, Wardrobe pulls, Location scouts, Call sheets.
- A breadcrumb pill at the top reads "All › Welcome company projects › Welcome Fall Campaign".
- At the leaf level the dots become a floating 3D-ish constellation of actual items: images, moodboard ("MORE INFORMATION" collage), documents, Slack messages, a "Fall campaign shot list" table (Setup / Motorcycle wide / Handlebar detail / City window / Couch portrait / Jacket details / Reverse angle / Walk-up, each tagged Select/Hero/Hold/Alt), a casting doc, and a "People on this shoot" card (Brennan Jones – Cast, Sephira Lily Street – Cast, Mia Teresa – Photographer).
- Hovering or focusing an item enlarges it. For example, a Slack thread card reads "Brennan Jones · Slack · Aug 21, 2024 — 'The wide one reads. You can se…' / You: 'Keeping that for the spread. The handlebar close-up can sit next…'".
- "Ask Truffle" bar at the bottom, home icon bottom-left, settings bottom-right.

Release notes:
- Oct 23: "Introducing Context map. Explore the people, projects, meetings, and notes Truffle knows about. Switch between All time and Now, hover over anything for more context, or ask the map questions like 'What project was I working on last week?'"
- Nov 5: "A new iteration of Context map. View and search across everything your Truffle knows about you."

Source: https://truffle.net/ (highlight-map) ; https://docs.truffle.net/release-notes/index

## DREAM view (overnight personal model / weight updates)

Homepage caption: "Truffle forms an intelligence unique to you by updating its model weights directly on your device." Demo file: 03-post-dream-gallery-2026-11-30-60fps.mov.

What the demo shows: a horizontal, scrolling gallery of translucent glassy orbs, one per night's dream. The first orb is plain grey (the base model). Later orbs gain cyan, then cyan+violet, then multicolor pink/green/blue interiors, so the personalization accumulates visually. Each orb has a date and a first-person summary of what was learned. The loading state shows blurred text like "Thinking through what matters most to you".

Dream captions read from the video:
- Nov 30, 2026: "I'm learning to bring your personal taste into the tasks I handle. I'll aim for my output to feel closer to how you'd do things."
- "I'll start our stand-ups with the questions you usually ask first."
- "I'll keep the portraits you come back to at the top of your references."
- Dec 2: "I'll surface your Dune tickets when you're getting ready to leave."
- Dec 4: "When you change your coffee order, I'll remember what you picked last."
- "I've noticed you like to leave Sundays open for an Erewhon run."
- "I'll surface Mercury alerts that affect a decision you need to make."
- "I'll use the music you come back to when I suggest nearby shows."
- "I'll keep the latest call sheet ready for the crew after Brennan checks it."
- "I'll keep late-night edits together for your next review."
- Dec 10: "I'll flag changes to the shoot budget before the next update."
- Dec 11: "I'll group the Turrell references you saved so you can find them together."
- "I'll put a couple of distinct directions in the first draft."
- "I'll group the reminders you tend to skip so you can check them together."
- Dec 14: "I'm seeing two directions in your moodboards. Some feel warm and analog. Others are spare and textured."
- Dec 15: "I'm getting a clearer sense of how you shape a shoot, from the references you save to the edits you make. I'll carry that through to the next round of selects."

Release note (Nov 5): "Your Truffle can now dream. Head to Settings to choose your preferred dream duration."

Source: https://truffle.net/ (highlight-dream, Mux video tibA00su…) ; https://docs.truffle.net/release-notes/index

## Continuous learning system: three layers (journal)

"Truffle ships with an always-on model. It runs 24/7, processing context from the user's apps, deciding what is worth sharing, what it can handle on its own, and what is noise. It also handles direct requests and basic conversation."

"The learning system has three layers. Context adapts as an interaction or input stream unfolds. This raw context gets distilled into summaries, memories, and behavioral insights... Dreaming then consolidates the behavioral insights into the weights of the model. All of this, including data generation and training, runs fully on-device."

Conclusion: "Truffle learns at three speeds... Facts and general knowledge stay in memory. Only behavioral policy makes it into the weights... And of course, it's all local." Authors: Matt Firth & Dylan Lanigan-Smith, Dec 3, 2026.

Source: https://truffle.net/journal/continuous-learning-on-truffle

## Harness: multiple parallel contexts with a shared global store

"the harness runs several contexts side-by-side while sharing global information across them. Each context can message any other and receives notifications about what the others have been doing. They share the user profile, memories, and behavioral insights, and a global store holds every context's history as a universal contextual backbone, so each can search and read what happened in the others." These map to the Main thread, side threads, and hidden System/Bulletin threads.

Source: https://truffle.net/journal/continuous-learning-on-truffle

## Layer 1: in-context learning plus lossless compaction

"The agent adapts as new messages, app updates, and tool results arrive. We persist some of this learning across context windows via a compaction system inspired by Ehrlich and Blackman's LCM: Lossless Context Management. It compresses the active context while maintaining the original information in the global store so that any context can search and navigate that history down to the original messages, and the compaction summary acts as a guide for what might be worth recalling." Release note (May 11): "Larger context window!"

Source: https://truffle.net/journal/continuous-learning-on-truffle

## Layer 2: memory system (user profile, memories, behavioral insights, custom instructions)

From the journal ("builds on standard memory systems and Karten et al.'s Continual Harness"):
- "The user profile provides personal information about the user."
- "Memories hold specific facts about the user's life and work, including people, projects, and details that will matter again."
- "Behavioral insights guide how the agent acts and are written and revised after the agent receives feedback, encounters tool errors, or learns from other interactions with its environment. These behavioral insights can be global, per-context, or even more narrowly situational." Insights "produce strong behavioral changes immediately."

From release notes:
- Jul 28: "View and edit User profile memory, a special category your Truffle weighs heavily"; "Search memories, filter by tags, and autocomplete tags when creating or editing memories"; "View and edit Custom instructions in Settings."
- May 11: "Improved memory with an embeddings model running locally on your Truffle."
- Aug 17: the tray has a "Create Memory" item.
- Aug 1: "New reminder tools make it easier for Truffle to remember and follow up."
- Background apps "can write or update on-device memory" (third-party summary).

Source: journal ; https://docs.truffle.net/release-notes/index

## Memory hygiene: stale-memory sweepers and weekly review

"When a user corrects a fact, a job for one of these workers is kicked off and it goes and sweeps every stored memory to make sure that it's updated everywhere. A weekly review also reads the user profile, every memory and behavioral insight, and retires what a newer entry replaces, what no longer exists, or what is just plain stale and outdated."

Source: https://truffle.net/journal/continuous-learning-on-truffle

## Layer 3: Dreaming, the nightly on-device training pipeline

- "Data generation, training, and evaluation all run overnight locally on the Truffle when the user is idle." Training "waits until sufficient data has been accumulated and the user is idle overnight."
- "Each behavioral insight change is recorded with what caused it, and these changes are used as the starting point for a data generation agent to navigate Truffle's history over the day and find moments to learn from."
- Nightly, the agent "reviews new history across all contexts and selects moments worth learning from... finds the moments that caused each change, then tracks down other moments where the same lesson applies." It also mines successes and failures in "understand the user's intent, match their preferences and voice, use tools effectively, recover from errors, and ground claims in evidence."
- Lesson-writing rules: "No replacement answer or verbatim wording from the original completion" and "No usage of facts that were only available after the recorded moment."
- "users can reject any recorded lesson if it does not match how they want their Truffle to behave."
- Why weights rather than context: insights pile up and compete for context, and instructions get diluted as the window fills.

Source: https://truffle.net/journal/continuous-learning-on-truffle

## Training objective: self-distillation details

- "At the core our objective is self-distillation. The student and teacher score the same recorded completion. The student sees the set of behavioral insights that were already in place prior to the recorded moment, while the teacher sees the behavioral insights updated after that moment and the lesson for it."
- Mask the first and last few tokens from the loss (prevents end-of-text collapse).
- Modulate between reverse and forward KL by student/teacher disagreement.
- Up-weight tokens followed by sustained future disagreement (inspired by FIPO).
- Experimental attention masking so the teacher's lesson can attend to the original completion but scored tokens cannot copy it.
- Rejected or limited methods: GRPO/RLVR, SDPO, RESD, OPCD, and SDPO from User Interactions.
- Signal findings: 1% of tokens carry 36.5% of the signal, 5% carry 63.8%, 10% carry 78.4%.

Source: https://truffle.net/journal/continuous-learning-on-truffle

## Adapter evaluation, promotion, rollback

"Each training run produces a candidate adapter which must pass a series of checks before being made active."

Evaluation suite: 17 evals, 15 likelihood-based (language modeling, general knowledge, code/math, pre-recorded tool-use trajectories) plus 2 generation-based: IFEval and Hermes Function Calling.

Personalization evals built from held-out moments:
- Gold-standard perplexity.
- Preference margin (corrected vs original response).
- Authorship margin (the user's real messages vs generic rewrites).

Promotion: each candidate is compared against the best adapter so far, accounting for eval noise. "If any evaluation regresses meaningfully, the candidate is discarded... Otherwise the candidate is promoted."

Rollback: "Every adapter is tracked and stored and the user can roll back or reset to no adapter at any time."

Reported results: one night cut gold perplexity by 19% and moved the preference margin from 0.010 to 0.177 nats/token. The authorship margin went from negative to 0.158. Across 13 adapters: MMLU-Pro 58.6–60.0% (base 58.3–59.8%), FineWeb perplexity 8.53–8.86 (base 8.55).

Source: https://truffle.net/journal/continuous-learning-on-truffle

## Distillation into newer base models (future)

FAQ: "If the model is frozen but continually updates, what happens if a new, better model comes out? Truffle models can distill themselves into other, newer models. This feature isn't available yet and we will have more to share in the future."

Source: https://truffle.net/ FAQ

## Proactive agent and background context pipeline

- "Background apps run on a schedule and feed context into Truffle's proactive agent. Foreground apps are callable tools; background apps are context producers."
- submit_text(content, uris, priority) queues context. Priority is used for urgency.
- "Background context can trigger action in any app, not just yours. If an Instagram message about an Amazon order lands in the proactive agent's context, Truffle might use your Amazon app to add the item to cart."
- Background apps can call their own foreground tools via ctx.connect_foreground().
- Auth failures: after 3 consecutive failures the runtime is told needs_intervention=True and the user is prompted.
- Aug 1 release: "Truffle takes more initiative, helping you stay ahead of tasks with less prompting."
- "App installation can trigger background research, giving Truffle richer context."

Source: https://docs.truffle.net/sdk/ambient-app ; release notes

## Schedules / scheduled tasks / automations

- Background app schedule types: interval (duration with ms/s/m/h/d suffixes, daily_window, allowed_days or forbidden_days), always (a continuous process for websockets/streams), and times (run_times HH:MM with day gating).
- User-facing: "Scheduled tasks are now more reliable" (Aug 1).
- Radiance has a Schedules screen "for browsing, sorting/filtering, and creating or editing automations" (Jul 11).
- Tray menu has "Create Schedule".
- Example prompt: "set a scheduled task to keep your LEDs dimmed every night from 8 pm to 6 am".
- Terms: "recurring or background tasks you expressly enable, within the scope you set... Manage or stop recurring tasks."

Source: docs.truffle.net ambient-app + release notes ; https://truffle.net/legal/terms-of-service

## Orchestration across apps / authorized actions

- FAQ: "we care more about truffle completing tasks and orchestrating across apps."
- Terms: "When you instruct an app to make a purchase, book a service, send a message, or perform another task, you authorize it to take the actions within that instruction. This includes recurring or background tasks you expressly enable." Also: "AI can make mistakes. Review important information."
- Demos show cross-app actions: booking a table from an iMessage memory, ordering coffee (Erewhon), buying Dune tickets, finding a used book on eBay, checking a Lyft refund via Gmail, and messaging coworkers ("I'll ask Gokul and Gabriel").

Source: https://truffle.net/ ; terms

## Integrations / app catalog (named apps)

Release notes:
- Nov 14: Claude, ChatGPT, Robinhood, WhatsApp, Discord "and more".
- Nov 5: Uber, Uber Eats, Amazon, Erewhon.
- Oct 23: Granola, Figma, Mercury, Kalshi, X, PhotoCraft, LightCraft, SoundCraft, Spotify, Apple Music, Calendly.
- Aug 17: Higgsfield (AI images/video), Pinterest.
- Jul 4: Alpha Vantage (market data), Internet Archives (Wayback, Open Library, Gutenberg).
- Jun 26: Daily News (9am curated digest), X (browse and surface interesting posts), Firecrawl.
- Apr 19: Obsidian (via a local bridge).
- Apr 26 screenshot of Symphony > Apps: Discord, Granola, Linear, Parallel Search, Viator, Whoop, plus an "Add MCP +" button.

SDK examples: exa, home-assistant, obsidian, arxiv, whoop, notion, viator, Todoist (remote MCP).

Other mentions:
- Gmail (personal and work), Slack (multiple workspaces), Google, GitHub, IMAP, iMessage, Notion.
- Seen on Home cards: Posh, Booking.com, Lyft, Tumblr, AMC, Yelp, Google Calendar/Meet, California State Parks.
- A VNC app exists for browser-based setup.

Privacy policy: "optional Claude or ChatGPT integrations, may send authorized content to the selected provider." Integrations may be marked "unofficial".

Source: https://docs.truffle.net/release-notes/index ; terms ; privacy

## App model (SDK): foreground, background, hybrid; MCP-based

- "A Truffle app is a containerized Python program that runs on your Truffle." Shapes: Foreground (on demand, exposes MCP tools over streamable HTTP; stdio not supported), Background (scheduled, submits context), Hybrid (both).
- Native remote MCP connectors (truffile_version 5, metadata.foreground.connector, upstream_url): firmware proxies the upstream MCP server and handles OAuth discovery, dynamic client registration and token storage.
- Install steps: bash, files, text (with validator), oauth (standard or remote-MCP with DCR), welcome, plus firmware browser/VNC setup cards and device-code approval.
- Containers are Alpine with Python. Bundles are limited to 200 MiB. Apps auto-update.
- "Your Truffle lets you know when an app requires you to sign in." "Ask your Truffle to install or delete apps available on the App Store." There is an App Store.
- Tool annotations: readOnlyHint/destructiveHint. Tool icons are Phosphor icons.

Source: https://docs.truffle.net/sdk/building-apps ; focus-app ; accounts ; install-steps

## Self-authored tools and apps

"RunToolScript: Your Truffle can write its own tools and save them for doing your favorite workflows." Examples:
- a FIFA World Cup schedule tool;
- "every time there's a GitHub PR assigned to me I want you to message me in my personal DM on Slack";
- sorting marketing/spam emails into a folder without deleting them.

Also announced: "Truffle being able to make its own apps and install them for itself" and "App skills!" (Apr 19 'coming next week'). The LED skill is referenced: "read the LED skill then overhaul every single action + state".

Source: https://docs.truffle.net/release-notes/index

## Multiple accounts and tool permissions

Aug 29, 2026: "connect multiple accounts to your apps... multiple Slack workspaces and... personal and work Gmail." "Permissions are scoped to each account and default to read-only. Set permissions for each app connection, or choose a global permission: Read only, Read and write, or Auto review."

CLI modes: default (inherit device policy), read-only, read-write, auto-review (with --notes, e.g. "Review external writes"). Accounts can be renamed (e.g. "Work"), reconnected and deleted. App permissions are reviewable in Truffle Mobile and Truffle Desktop.

Source: https://docs.truffle.net/release-notes/index ; https://docs.truffle.net/sdk/deployment

## Browser app / Browser Use

- Terms: "The Browser app comes preinstalled on your Truffle and allows the AI to browse the public internet out of the box. The AI can access authenticated websites through Browser only after you have explicitly logged into those sites and granted it permission to navigate them."
- Nov 5 release: "Browser Use gives your Truffle access to a cloud browser while credentials for sites you sign into remain stored locally on your Truffle."
- Privacy: "When the AI uses the preinstalled Browser app, the websites and search services it visits receive its requests."
- Infer mode built-in tools: web_search and web_fetch.

Source: terms ; privacy ; release notes ; docs.truffle.net/sdk/cli

## Meetings

Sep 23, 2026 (Symphony): "Your Truffle can now sit in on your meetings, both online and in person." Also: "A new Settings UI, with a lot more configuration, like audio controls."

Source: https://docs.truffle.net/release-notes/index

## Notifications and widgets

- Nov 14: "Desktop notifications. Your Truffle can now reach you anywhere on your Mac. Turn on desktop notifications in Symphony under Settings → Account."
- iOS Radiance: "Home Screen widgets" (Sep 28); "Add Truffle as a widget on your iPhone Home Screen or Lock Screen" (Aug 1).
- Terms: "Truffle Mobile and Truffle Desktop notify you when your device is downloading an update."
- Unread state on Convo threads.

Source: release notes ; terms

## Desktop app: Symphony (Truffle Desktop)

- Platforms: Windows, macOS (Intel, Apple Silicon), Linux. Downloads at truffle.net/client/download/{mac-arm64,mac-x64,win,linux}, which redirect to S3 builds of Symphony 2.0.132 (.dmg/.exe/.AppImage).
- Screens: Home, Convo, Context map, Settings (Apps with "Add MCP +", Account, Device, Check for Updates), Custom instructions, memory editor, and a dream-duration setting.
- System tray (Aug 17): Open Conductor, Open Convo, Create Schedule, Create Memory, Turn On/Off Remote Access, Turn Off LEDs, Disconnect Device, Open Symphony, Quit Symphony.
- Device onboarding happens in Symphony, which shows the User ID used by the CLI.
- Sign-in: password with recovery codes as fallback (May 11). A username/password account flow.

Source: https://docs.truffle.net/client/overview ; release notes

## iOS app: Radiance (Truffle Mobile)

Distributed via TestFlight. Features:
- New onboarding, redesigned Convo and Settings.
- Dictation (tap or hold).
- Side chats.
- Home Screen and Lock Screen widgets.
- In-app app installation.
- Quick menu above the message bar for Search, Schedules and Settings.
- Conversation search.
- Schedules editor.
- Settings for device, account, apps and recovery code.
- Launches straight into the conversation.
- Factory reset available from Mobile and Desktop.

Homepage: "Desktop and iOS apps"; "You can connect to your Truffle through our desktop and iOS apps."

Source: https://docs.truffle.net/release-notes/index ; https://truffle.net/

## Onboarding

- Sep 23 and Sep 28: new onboarding in Symphony and Radiance.
- Aug 1: "A more personalized onboarding experience helps Truffle get to know you naturally as you use it."
- May 11: "A good time to have a chat with your Truffle and get it to know you."
- A Home card reads: "I've been getting to know you from Gmail, Slack and Notion."
- App install can trigger background research.
- Hardware setup (user guide): plug the ferrite end into the USB-C port at the "equator"; no power button; lights come on within about 10 seconds.
- CLI: onboard in Symphony first, then truffile scan/connect and approve the session on the device.

Source: release notes ; user guide PDF ; docs.truffle.net/sdk/cli

## Remote access

- FAQ: "Enable remote access in the desktop or iOS app settings, then leave your Truffle powered on and connected to the internet at home."
- Terms: "To connect locally, your Truffle and the device running Truffle Mobile or Truffle Desktop must be connected to the same local Wi-Fi network. To access your Truffle from outside that network, you must enable remote access in Settings. Remote access uses relay infrastructure operated by Deepshard and is available only when you explicitly enable it."
- Privacy: "Remote access uses a pass-through relay... designed so that Deepshard cannot read the content passing through it and does not retain that content or relay traffic logs."
- The tray has a remote access toggle.

Source: https://truffle.net/ ; terms ; privacy

## Privacy, air-gap and local data

- FAQ: "Truffle can be verifiably air gapped with no information leaving the device. All data is processed and stored locally unless you connect tools like other inference providers and internet enabled services. All firmware and software to keep data private is developed in house by our team in Los Angeles, CA."
- Privacy policy: local storage of "prompts, conversations, files, connected-account information, summaries, and memories". "Credentials... including access tokens and browser sessions, remain on your Truffle." "Apps may work in the background within the permissions you grant." "Deepshard does not automatically receive your conversations or files, or collect general usage analytics or crash reports."
- Device telemetry: disk space, installed models and apps, running software, online status, serial, IP, software version.
- "Built-in AI does not send your content to external AI providers." Data stays until device reset.

Source: https://truffle.net/ ; https://truffle.net/legal/privacy-policy

## Software updates

"When your Truffle is powered on and connected to the internet over Wi-Fi, it automatically checks for and downloads available updates." Deepshard may push troubleshooting updates after informing you. App and client updates are separate from device updates. Weekly releases. Apps auto-update.

Source: https://truffle.net/legal/terms-of-service ; release notes

## LEDs / device lights

The device has LEDs ("lights come on within about 10 seconds"). LEDs can be controlled by the agent: "Control your LEDs with your Truffle", scheduled dimming, and themes ("change the whole LED theme to follow a Tron-like vibe"). "remember that you're the representation of convo": the LEDs represent Convo/agent state. The tray has "Turn Off LEDs". The launch film shows a glowing gradient (violet/pink) shell.

Source: https://docs.truffle.net/release-notes/index ; user guide

## Models and inference

- FAQ: "Today, we run Qwen 180B next at full context length on device." Specs: "Up to 180B parameters on-device." Apr 19 release: Qwen 3.6 now runs. Orin variant: Qwen3.5 Flash-Next.
- Speed: "Our compiler work is still in flux". They aim for "useful speed" rather than raw tok/s. The Orin variant does "30 tokens/sec decode and 850 tokens/sec prefill at full context length for Qwen3.5 Flash-Next."
- OpenAI-compatible inference API at http://<device-host>/if2/v1/models and /if2/v1/chat/completions (stream SSE, reasoning {enabled}, tools, tool_choice, image_url jpeg/png/bmp).
- The local embeddings model is used for memory.

Source: https://truffle.net/ ; https://docs.truffle.net/sdk/inference

## Developer CLI: truffile

pip install truffile (Python 3.12+). Commands: scan, connect <device> --user-id, disconnect, list apps/devices, load all/skills/examples (agent skills: truffile-cli, truffile-convo, truffile-infer, truffle-app-creator), create, validate, deploy (--dry-run/--update/--replace/--answers-file), connections add/reconnect/rename/permissions/delete, delete, models, convo (REPL and one-shot with JSON output and exit codes 0/1/2/3/75/124/130), infer (REPL with /mcp connect, /attach, generation controls), convo reset [--hard], users clear-other. Agent-friendly docs (llms.txt). An agent setup prompt is provided for Claude Code/Codex.

Source: https://docs.truffle.net/sdk/cli ; https://docs.truffle.net/sdk/installation

## Hardware specs

- Dual T1 accelerators "built for quantized inference, linked for tensor parallelism", 320 INT8 TOPS.
- 8-core Arm CPU with integrated GPU and NPU.
- 128 GB total memory (96 GB LPDDR5 for the accelerators, 32 GB system); 512 GB NVMe SSD.
- 100W USB-C (20V/5A) adapter included; 60W average; 1× USB-C, power only ("does not connect to a computer").
- Wi-Fi 5 dual-band; Bluetooth 5.0. Contains FCC ID TX2-RTL8822CE.
- No power button, no battery, internal fan, sealed shell.
- T1 chip: "close partnership between us and a fabless CIM NPU vendor in China who tapes out at TSMC"; in-house compilers, "proprietary quantization" and firmware.
- In the box: Truffle¹, 100W USB-C adapter and cable (ferrite end), getting started guide.

Source: https://truffle.net/ ; user guide PDF https://cdn.sanity.io/files/edxlhhjf/production/34abfe7d6a4b9f24b5aa0b76f1a69e989e6caf20.pdf

## Pricing, variants, batches

- "From $1,999 or $180.43/mo. for 12 mo." via Shop Pay Installments / Affirm (0–36% APR).
- Dual T1 variants: Batch one $1,699 (sold out, ships Jan 31, 2027, size 15); Batch two $1,999 (ships Feb 28, 2027, size 1185); Batch three $2,299 (ships Mar 31, 2027).
- NVIDIA Orin, 64 GB: $4,499, ships end of December 2026 (20 units) or January (80 units). US only, no financing. Not eligible for trade-in toward Dual T1. The FAQ says "While this has less ram, it is also a more expensive product."
- 14-day returns; 1-year limited warranty. Free worldwide recycling take-back.

Source: https://truffle.net/ (Shopify product data) ; https://truffle.net/legal/returns-and-warranty

## Reset, account deletion, data control

"factory reset setting in Truffle Mobile or Truffle Desktop". "Revoking access does not erase previously retrieved information. Account deletion, app removal, and device reset are separate." CLI: convo reset (soft) and --hard (clear persisted Convo state); users clear-other. Dream adapters can be rolled back or reset to no adapter.

Source: privacy ; returns ; release notes ; journal

## Site map / pages enumerated

- truffle.net pages: / , /journal, /journal/archive, /journal/archive/updates, /journal/archive/test-category, /journal/continuous-learning-on-truffle (the only post), /legal/terms-of-service, /legal/privacy-policy, /legal/returns-and-warranty, /legal/recycle, /studio (CMS, disallowed), /client/download/*.
- 404s: /app, /download, /docs, /support, /faq, /help, /setup.
- External: docs.truffle.net (Mintlify; its General FAQ and Hardware pages say "coming soon"), checkout.truffle.net (Shopify), Discord discord.gg/itsalltruffles, X and Instagram @itsalltruffles.
- Support email: support@deepshard.org. Orin purchase email: shipping@deepshard.org.
- Web search found only secondary coverage; one outlet (glitchwire) says the technical docs don't confirm overnight LoRA training, though the Dec 3 journal post now describes it.

Source: https://truffle.net/sitemap.xml ; https://docs.truffle.net/llms.txt

