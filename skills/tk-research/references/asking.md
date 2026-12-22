# Asking the user

Every Thunderkit skill that needs a decision from the user asks through OpenCode's native
`question` tool, so the user picks an answer instead of typing one. This file is the shared rule;
skills link to it rather than restating it.

## The `question` tool

One call carries `questions`, a list in which each entry is one decision:

| Field | Content |
|---|---|
| `header` | a short title for the decision |
| `question` | the question, in one sentence |
| `options` | the choices, each with a `label` and a `description` |
| `multiple` | `true` only when the user may pick more than one option |

The answer to each question is the label of every option picked, or the text the user typed:
OpenCode adds a "Type your own answer" choice to every question by itself.

The tool name is a routing hint, not proof the tool is loaded. OpenCode checks the `question`
permission before it asks, and denies it to its built-in `general` subagent. A subagent's reply
goes to the agent that started it, not to the user: it returns the question and its options, and
that agent asks. If the call fails or the tool is absent or denied, use the fallback below; never
invent a tool name.

## Option rules

- One decision per question; independent questions may share one call.
- Two to four real options, the recommended one first.
- Keep each label exactly the value it stands for (a catalog key, `yes`, a path), so the answer
  comes back as that value. Say why an option is recommended in its description, never by
  changing its label.
- Options go in the choice list, never written into the question text.
- Never add an option for free text; accept typed text even when it matches no option.
- Model choices list catalog keys from `references/models.json`, never invented keys.

## Numbered-list fallback

Only when the `question` tool cannot be used: ask the question in one sentence, then a numbered
list of the same options with the recommended one first, ending with
`N) Something else - type your answer`. A reply by number, by option text or in free text is valid.

Non-interactive runs (no user present) never block on a question: record the decision as
`unknown` and stop at the first gate that needs it. OpenCode cancels a question in such a run and
suggests carrying on with assumptions; Thunderkit does not. A question the user dismisses is
`unknown` too.
