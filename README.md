# auto-model

A Claude Code mod that picks the model and effort of each turn from the work at hand: the cheapest pair that will do the job well.

For every prompt typed in the main conversation, and for every subagent the session starts, one short Haiku call reads the request and decides, in order: how big the work is, which model it calls for, whether the session can switch to it, and which effort to run it at. The model and effort then apply to that turn's requests.

A subagent started by a workflow script keeps the models its author chose. The classifier only picks for the other subagents.

## Install

```sh
claude plugin marketplace add phvn-orga/auto-model
claude plugin install auto-model@auto-model
```

Install note: phvn-toolkit's own classifier must be off when this mod is installed (phvn-toolkit 0.32.0 or later). Two classifiers would fight over the same turn.

Linux and Windows are both supported.

## What it does

- Picks the model (`haiku`, `sonnet`, `opus`, `fable`) and the effort (`low` to `max`) of each prompt, with a one-line reason for each.
- Reads the GitHub issues a prompt links (the first three) with `gh`, and gives their title and body to the classifier. The prompt goes on as typed. An issue that cannot be read (`gh` missing or signed out, no access, no network) is left out of the pick.
- Reads the brief an Orca worker receives as a subagent's brief, on its task alone (see below).
- Keeps the prompt cache in mind. Each model has its own cache, so a switch re-reads the whole context. When the classifier's model cannot apply (see below), the current model stays and only the effort moves.
- Tells the main thread which model it runs on: at the first turn, each time the model changes, and again after a compaction. The line joins the end of the conversation, so the prompt cache holds.
- Holds any message that would wake an idle session when the cache is cold and the context is large, whoever sends it, and asks what to do with it (see below).
- Proposes a new conversation when the work calls for a model the session cannot switch to and the gap is worth it.
- Reads the topic register of the `topics` mod when it is installed, so a prompt that carries on an open topic is picked at that topic's level. It works without `topics`.
- Runs the turn that resumes the work after a compaction on the model the agent asked for, when the `context-guard` mod is installed (see below). It works without `context-guard`.
- Draws one row above the prompt: the model and effort pill, a spinner while the classifier reads, and the reason once the pill is clicked. With a subagent's transcript open, the row shows that subagent's model and why.

The classifier's guide is versioned. Each pick records the guide version that made it. The current guide (version 14) describes the 5.6 models.

### When the model changes

| | Stronger model | Weaker model |
|---|---|---|
| Context under 80k tokens | applies | applies to your own prompts only |
| Over 80k tokens, cache warm | asks you | asks you after five weaker picks in a row |
| Over 80k tokens, cache cold | applies | never by itself |
| First turn after a compaction | applies | never by itself |

A question about the model is only asked for a prompt you type. For any other (a notification, another mod's prompt), the model stays.

You can always choose the model: a pin, a `#` prefix, or the answer to a held prompt.

The agent can choose it too, when it asks `context-guard` for a compaction. The turn that resumes the work then runs on that model, up or down, without a question. An excluded model moves to the nearest allowed one, and your pin wins. After a move down, your prompts can move the session back up without a question. The history of decisions says that the agent asked, and why.

When a prompt arrived during the compaction, `context-guard` (0.5.0 or later) gives that prompt and the work the same turn. The turn still runs on the model the agent asked for, and the effort is picked for both.

### Orca workers

A worker started by [Orca](https://github.com/stablyai/orca)'s orchestration is a session of its own, and Orca types its brief into it as a person would. The mod recognises that brief by the fixed text Orca opens it with, from the start of the prompt:

1. optionally, `Please carry out this task from my Orca coordinator by following the brief I pasted below.`
2. optionally, a `<pasted_content …>` tag
3. `You are working inside Orca, a multi-agent IDE.`

The task is what follows the line `=== TASK ===`. The classifier reads it alone, with the guide's rules for subagents. A prompt that only quotes a brief, before or after words of yours, or a brief without that line is classified as a typed prompt. So is every other prompt of the session.

- A brief is never held, since nobody watches a worker's terminal to answer. The model changes under the same limits as for your own prompts, and otherwise stays while the effort follows.
- A model the coordinator named (`worker-start --model`) is pinned for the session. The effort stays automatic, even with `--effort`. A pin of yours wins, and `/auto-model auto` removes it.
- The history of decisions, which `/auto-model` lists, marks the prompt as a delegated brief.

### Held prompts

When the cache is cold and the context is large (80k tokens or more), or the classifier wants another model while a warm cache argues against switching, the prompt waits and the person is asked through `$.ui.ask`:

| Choice | Effect |
|---|---|
| Cancel | The prompt goes back to the input box (from a phone, it is dropped and its text is returned in the answer). |
| Send anyway / Keep | Runs on the current model. |
| Switch | Runs on the model the work calls for. |
| Compact | Compacts the conversation, then sends the prompt again. "Compact, then Opus" runs it on Opus. |
| New conversation | Starts a new conversation, then sends the prompt again. |

The engine refuses compact and load from `prompt.submit`, so "Compact" and "New conversation" drop the prompt and send it again once they ran. A prompt typed while the question is open joins it.

### Held messages

A message you did not type is held too when it would wake the session on a cold cache over a large context: a CI result or any other mod's prompt, the end of a background task, another session's message, a scheduled prompt. The question says who sends it and shows its text:

| Choice | Effect |
|---|---|
| Send | The message goes as it came. |
| Compact, then send | Compacts the conversation, then sends the message again. |
| Ignore | The message is dropped. A dismissed question does the same. Its text stays in the transcript. |
| Words of your own | The message goes, then your words as a prompt. |

One answer covers the messages that waited behind the first: sent, they find the cache warm; compacted, they all go in one prompt that names each sender; ignored, they are ignored too. Your own words passed on by a mod (a reply to a topic, the answer to an approval) and a scheduled command are each asked about alone, without the choice to compact: sent again, the first would read as refused to its mod, and the second could run twice.

Never held: a message delivered into a running turn, the work `context-guard` resumes after a compaction, anything in the session of an Orca worker, whose terminal nobody watches, a message with an image, and anything in a session a program runs (`claude -p`, the SDK).

## Usage

### `#<model>` prefix

Start a prompt with `#haiku`, `#sonnet`, `#opus` or `#fable` to name the model for that prompt alone. The effort stays the classifier's.

```
#opus why does this test fail only on CI?
```

### `/auto-model`

| Argument | Effect |
|---|---|
| none | Shows the state: pin, exclusions, last pick, cost of the classifier. |
| `auto` | Back to the classifier, removes the pin. |
| `haiku`, `sonnet`, `opus`, `fable` | Pins the model for the session, from the next prompt. The effort stays automatic and subagents stay classified. |
| `exclude` | Asks which models the classifier may never pick. |
| `why` | Opens the reason of the last pick on the band row and prints it. |

A pin or a `#` prefix can still name an excluded model.

## Options

Set them with `/config` or at install.

| Option | Default | Description |
|---|---|---|
| `excludedModels` | `["fable"]` | Models the classifier never picks: `haiku`, `sonnet`, `opus`, `fable`. |
| `excludedReason` | `too costly while the plan's usage runs high` | Shown by `/auto-model why`. |

## What it publishes

For other mods, such as an Orca companion:

- Noun `$.autoModel`, with `askAgain(): Promise<boolean>`. The classifier reads the last prompt again with the session as it stands (an Orca brief, on its task alone as the first time). During a turn, that turn's next requests go out with the new decision, never lowered. Between two turns, the next turn with no prompt takes it. It returns whether it asked: not while a pick is under way, nor before a first prompt.
- State `{ plugin: 'auto-model', key: 'picker' }`: the pin, the `#` prefix, the last pick (size, model, effort, reasons, guide version), what the main thread runs on, the decision history, every subagent that ran (model, effort, who chose it and why), and what the classifier cost.

The types are in `plugin/types/index.d.ts`.

## Known limits

- The classifier needs one Haiku call per prompt. Its cost is tracked in the state and shown by `/auto-model`.
- "Compact" and "New conversation" in a held prompt drop the prompt and send it again; the original is not kept in the history.
- Of what a prompt links to, the classifier reads GitHub issues only, without their comments: not pull requests, not work items of other trackers.
- On Windows, Orca types a command that fetches the brief instead of the brief. That prompt is classified as a typed one: fetching the brief from the mod would mark it as read by the worker.
- A worker shown as a chat in Orca is told the model its chat opened on, whoever chose it, so a model its coordinator named is not pinned there.
- The line that tells the main thread its model rides the request after the one that changed it. A turn of a single request leaves it to the next turn.
- A session that already holds more than 80k tokens when it starts gets a free switch on the first turn only.
- A message sent again after a compaction reaches the agent as this mod's, with its sender named in the text. The mod that sent it was answered that it did not go.
- A scheduled prompt held stops its schedule's work until you answer.
- Answering a held prompt from a phone through Remote Control has not been verified.
- A resend that fails for a phone prompt is only reported in a toast, which the phone does not show.
- The band row is drawn in the terminal only. Remote Control does not show it.

## License

MIT
