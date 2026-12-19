# Teknik Crew

Your own crew of AI members inside Teknik (web, desktop, phone). Each member has a name, a job, a personality, a face,
the tools you allow, their own notes, their own thread, routines, and a share of the task board. The crew room is
one chat where several members talk with you. Members run on the same agent loop as every chat, with any model you
have (a model on your Teknik Core (headless), a provider like OpenRouter or Anthropic, or a local server).

Concepts follow the Luna Crew the owner liked (named members, jobs, memory, routines, hand-offs, approvals, a room),
rebuilt for Teknik: original geometric faces, the Teknik look, plain wording.

## Members

- **Hire** from a template (Researcher, Inbox assistant, Coder, Planner, Writer) or from scratch. Names are unique
  per owner (any case) and `crew`, `everyone`, `team`, `all` are reserved for addressing the whole crew.
- **Tools** are a list of names. `mail_*` and `cal_*` allow whole families, so the Inbox assistant gets the email and
  calendar tools as soon as a connector provides them. MCP and plugin tools work the same way (`mcp__github__*`).
- **Notes**: up to 20 notes of 300 characters that only that member reads, kept by the member (`crew_note_add`,
  `crew_note_remove`) or by you in the Notes tab. Your shared memories are read by everyone.
- **Faces** (`app/js/crew-faces.js`): eight shapes from the logomark's language (one big rounded corner, square
  notches, offset blocks). Solid teal heads with dark features; idle blinks, thinking looks up with a small pulse,
  talking moves the mouth. Readable at 24 px and 96 px, and still with reduced motion.

## Talking

- **Member thread**: a normal conversation with that member's persona, notes and tools.
- **Crew room**: start with names to pick who answers ("Ava, ...", "Ava and Max, ...", "crew, ..."). Names count
  only at the start, so "Ava is great" is not an address. Unaddressed messages get one cheap routing call; if that
  fails the first member answers. Each member sees what the others said, labelled with their name.
- **Hand-offs**: a member can call `hand_to_crewmate`. The crewmate answers in their own thread (so the room history
  stays valid for the model), the answer comes back as the tool result. At most 2 hops, never back to someone already
  in the chain.

## Task board and approvals

Anything that acts outside the chat goes on the board first: running commands, writing files, MCP tools not marked
auto, plugin tools, and the connector actions (sending mail, answering invites). Three answers:

- **Refuse**: denied, the member is told not to retry.
- **Allow once**: runs this time only.
- **Always allow**: runs now and from then on for that member and tool (Settings tab lists and removes these).

Approvals work from the chat card (Allow, Deny, Always allow) or from the board. Background work (routines, watchers)
waits up to 10 minutes; after that the task stays on the board, and approving it later runs the action, posts the
result in the member's thread and lets the member carry on.

## Routines

- **Schedule**: plain English or cron, in your time zone ("weekdays at 7:30am").
- **Watch**: wakes on events: `mail`, `calendar`, `schedule`, `webhook`. Connectors call
  `crew.trigger(userId, memberId, {type, summary, data})`; you can also POST `/api/crew/members/:id/trigger`.
- **Morning brief**: built from what the member can reach right now: today's calendar and important mail when the
  connector tools exist, open tasks from the board, and news on topics you pick (when web search is up). It sends a
  push notification when the push module is installed.

## Files

- Core: `core/crew/index.js` (members, running, room, hand-offs, approvals, routines, trigger), `core/crew/when.js`
  (plain English to cron, time zones), `core/crew/templates.js`, `core/crew/faces.js`, `core/api/crew.js`,
  `migrations/009_crew.sql`.
- Hooks outside the crew files: `core/agent.js` (optional `extraTools`, `toolFilter`, `approvalPolicy`,
  `onApprovalResult`, `speakerId`; crew-room name labels), `core/api/conversations.js` (crew conversations go to the
  crew handler and stay out of the chat list), one register line in `core/server.js`.
- App: `app/js/crew.js`, `app/js/crew-faces.js`, `app/crew.css`; sidebar entry and `/crew` routes in `app/app.js`.
- Tests: `test/crew-core.test.js`, `test/crew-app.test.js`.
