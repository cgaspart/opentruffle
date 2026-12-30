# Frontend review · 30 December 2026

The biggest friction came from losing work when the screen changed, waiting for controls to settle, and having to scroll past secondary information. The changes prioritize the iPhone Duo while keeping the same routes, desktop controls and visual style.

## What changed

| Area | Friction observed | Change |
| --- | --- | --- |
| Home and approvals | Switching between one and two columns could reset a rejection note or an open confirmation. | Cards keep their state through the transition. A delayed confirmation also leaves focus in the field being edited. |
| Card conversations | Opening a card could raise the keyboard before reading it. Long answers pushed controls out of reach. | Touch opens the card ready to read. Close and Ask stay visible. A wide window shows the card beside the conversation. |
| Chat | A slow send could erase the next draft or attachment. Searching older messages left a long trip back. | New drafts survive acknowledgements. A failed send restores the text and files for retry. Latest returns to the end of the conversation. |
| Search and Map | Enter could open a result for the previous query. Returning from a Map item meant finding the result again. | Results track the current query. Conversations can be filtered by title. Map offers a topic list and restores the selected result and query. |
| Navigation and Dream | The chat collapse icon hid the way home, and Dream was hard to find. | Chat shows a Home icon or a return to the originating card. Home labels Dream and Chats. Dream surfaces the latest summary, next run and browsable history. |
| Settings | Box status occupied the first screen. Rotating into the sidebar layout could discard unsaved changes. | All 17 sections are searchable by title, description and related terms such as “recovery codes”. Status follows the links. The active form stays mounted across rotations. |
| Keyboard and motion | The install hint, accessories and quick actions could crowd out the conversation. Moving cards made touch targets harder to hit. | The hint hides while typing. The menu accounts for real draft height and keyboard space. Idle cards and the idle background stay still on touch screens. |
| Sign-in and setup | Recovery codes were cramped in narrow columns. Progress dots were hard to count. | Narrow layouts use one column for recovery codes. Setup shows the step number and total. |

## How much fits on the first screen

With the same sample account, default text size and the install hint visible, the first Settings link moved from 385 to 151 CSS pixels below the top of the outer screen. The counts below include only complete rows above the hint.

| WebKit viewport | Before | After |
| --- | ---: | ---: |
| Outer portrait, 382 × 580 | 0 of 17 | 4 of 17 |
| Inner portrait, 669 × 867 | 5 of 17 | 17 of 17 |
| Inner landscape, 951 × 585 | 8 of 17 | 17 of 17 |

The test sizes follow [WebKit’s iPhone Duo viewport table](https://webkit.org/blog/18486/#viewport-sizes). The quick actions check also goes through outer landscape at 594 × 368 and a split window at 385 × 571. The browser tests simulate touch, resizing and keyboard space. Physical keyboard movement, device safe areas and the fold itself still need an on-device check.

## Next priorities

1. **Check the installed app and Safari on a Duo.** Start a four-line reply, attach a file, open quick actions, unfold, rotate and return to the outer display. Check that the selected action is visible and the draft survives. Repeat with a Settings edit and a card approval note.
2. **Check reading order and larger text.** Test Home with VoiceOver through a fold. The narrow layout visually orders cards by priority across two underlying columns. Verify that navigation follows the visible sequence, then try enlarged text in Settings and chat.
3. **Measure cold launch and long chats on the phone.** The current build reports about 366 kB of compressed JavaScript in the entry bundle and 141 kB in the separate Map bundle. Measure time to type in a fresh session and scrolling during a long streamed reply before deciding what else to load on demand.
4. **Review the macOS screenshot baselines.** The Home stories were captured and rerun on Linux. Compare and refresh the platform-specific macOS references in their native environment.
