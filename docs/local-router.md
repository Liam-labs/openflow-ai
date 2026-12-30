# Local-first job router

The router answers one question: can a free model on your own computer do this job, or does it need a paid cloud model? It shows the reason for every answer.

For a short introduction, read the [knowledge-base page](../kb/local-router.md). This guide covers the answers, the profile file and the privacy rules.

## What it does not do yet

The router gives advice only. No part of OpenFlow acts on its answers in this version. It does not start jobs, load models or change an agent's model.

The policy has three modes: `suggest`, `auto_local_only` and `auto`. OpenFlow saves your choice and writes it on each receipt. All three behave the same today, because nothing reads the mode to switch a model.

## The five answers

| Answer | Meaning | What you do |
|---|---|---|
| `local` | A local model fits and can run now, or loads by itself. | Use it. |
| `hold_then_local` | A local model fits but is not loaded. A direct call does not load it. | Ask the model's server to load and hold it, then send the job. |
| `wait_local` | A local model fits, but another job is using it. | Wait. The router never suggests a paid model because a local one is busy. |
| `cloud` | No local model fits or is running. | Use the suggested cloud model. This can cost money. |
| `refuse` | No local model fits, and cloud is not allowed or has no API key. | Read "What would flip this choice?" on the receipt. |

If several local models fit, the router prefers one rated `good` over one rated `check`. It looks for `local` first, then `hold_then_local`, then `wait_local`.

## How it decides

The router checks each local model in this order:

1. **Privacy.** For a `local_only` job, can data leave the computer some other way?
2. **Abilities.** Can the model read this input, use tools if the job needs them, and hold the text? It wants 25% more room than your estimate.
3. **Rating.** How well does this model do this kind of job?
4. **Availability.** Is the model running, busy, or able to load in the free memory?

It looks at cloud models only when no local model can run, load or be waited for, and only when the job is not `local_only`.

### Ratings

You rate each model for six kinds of job: `code_changes`, `bug_fixing`, `data_extraction`, `writing`, `plan_review` and `image_reading`.

| Rating | What the router does with a local model |
|---|---|
| `good` | Uses it. Warns you if you recorded no evidence. |
| `check` | Uses it, and tells you to review the result. The policy can switch this off. |
| `avoid` | Never uses it for this kind of job. |
| `not_tried` | Does not use it, unless the policy allows untested models. |

A kind of job that you leave out counts as `not_tried`.

## Private jobs

Mark a job `local_only` when its content must stay on your computer. The router then never suggests a cloud model.

A local model alone does not keep a job private. An **agent seat** is an agent that works in an OpenFlow channel. Other parts of OpenFlow can see what it writes there, and some of them can use a cloud model. A **direct call** goes straight to the model and skips the channel.

You list these paths in `leavesPc` in the profile file. For each path:

- `scope` says when it applies: `seat`, `direct` or `both`.
- `canStop: true` means you can switch the path off. The router accepts the job only when you say that you have done so.
- `canStop: false` means nobody can switch it off. The router always refuses a `local_only` job on that path.

**The router believes your list.** It does not look at network traffic. If `leavesPc` is empty, it reports that nothing leaves the computer, even for a seat. List the seat paths for every local model that an agent uses.

Set `local: true` only for a model that runs on your own machine. Ollama can also list models that run in Ollama's cloud. The router treats those as offline, because they do not run on your computer. It cannot spot this for other tools.

## Add your own models

Until you add a profile file, the page shows made-up example models. Their ratings are starting points that nobody has measured. The same is true of the ratings on the built-in cloud suggestions. The router marks them all as having no evidence, and warns you when it uses one.

1. Save the file as `.AppData/local-router-profiles.json` in the OpenFlow folder. To keep it somewhere else, set `LOCAL_ROUTER_PROFILES_PATH` in `.env` to its full path, then restart OpenFlow.
2. Start from this example and change the values:

```json
{
  "schemaVersion": "local-router-profiles/v1",
  "updatedAt": "2026-12-30T12:00:00Z",
  "source": "my-computer",
  "jobKinds": ["code_changes", "bug_fixing", "data_extraction", "writing", "plan_review", "image_reading"],
  "models": [
    {
      "modelId": "example-model:latest",
      "label": "My local model",
      "provider": "ollama",
      "local": true,
      "contextWindow": 32768,
      "inputModes": ["text"],
      "toolUse": false,
      "maxConcurrentSeats": 1,
      "minFreeRamGb": 8,
      "usualLoadSeconds": { "min": 5, "max": 20 },
      "activationMode": "on_demand_auto",
      "costTier": "free_local",
      "jobs": {
        "data_extraction": { "rating": "good", "evidence": "real_session" },
        "writing": { "rating": "check", "evidence": "real_session", "note": "Check names and dates." },
        "plan_review": { "rating": "avoid", "evidence": "real_session" }
      },
      "leavesPc": [
        {
          "id": "shared_channel",
          "what": "Agents that use a cloud model can read messages in a shared channel.",
          "scope": "seat",
          "stoppedBy": "Use a channel where every agent runs a local model.",
          "canStop": true
        }
      ]
    }
  ]
}
```

3. Reload `/local-router`. Your models replace the examples.

If your file lists local models only, the router adds its built-in cloud suggestions, so a `cloud` answer is still possible.

**A mistake in the file stops the router.** It shows an error and gives no advice. It does not go back to the examples, because that would drop your privacy rules. A missing file is different: the router then uses the examples. If you set `LOCAL_ROUTER_PROFILES_PATH` and no file is there, the status API returns a warning. If your own models do not appear, check the file path first.

### Fields

| Field | Needed | Meaning |
|---|---|---|
| `modelId` | Yes | The model's exact name. For Ollama, use the name that `ollama list` shows. |
| `label` | Yes | The name you see on the page. |
| `provider` | Yes | `ollama` for Ollama. For another local server, a name such as `llamacpp`. |
| `local` | Yes | `true` if the model runs on your machine. |
| `contextWindow` | Yes | The most text the model can hold, in tokens. A token is about three quarters of an English word. |
| `inputModes` | Yes | Any of `text`, `image`, `audio` and `video`. |
| `toolUse` | Yes | Whether the model can use tools. |
| `jobs` | Yes | A `rating` and its `evidence` (`benchmark`, `real_session` or `none`) for each kind of job. `note` and `updatedAt` are optional. |
| `leavesPc` | Yes | Ways that data can leave the computer. See [Private jobs](#private-jobs). |
| `activationMode` | No | `always_ready`, `on_demand_auto` (loads itself) or `on_demand_hold` (you must ask first). Set `on_demand_auto` for Ollama. |
| `maxConcurrentSeats` | No | How many jobs the model can do at once. |
| `minFreeRamGb` | No | The free memory it needs to load, in GB. |
| `usualLoadSeconds` | No | The usual shortest and longest load time, in seconds. |
| `costTier` | No | `free_local`, `low`, `medium` or `high`. |

The router refuses a field that it does not know, so a spelling mistake shows up as an error.

## How it sees your models

The router reads status only. It never loads a model, and it only contacts servers on the same machine as OpenFlow.

- **Ollama:** it reads the list of installed models and the list of loaded models. It uses `OLLAMA_HOST`, then `OLLAMA_BASE_URL`, then Ollama's usual local address. If the address is on another machine, the router does not contact it and shows the models as offline.
- **Another local server:** set `LOCAL_ROUTER_HEALTH_URL` in `.env` to its health address. Without it, the router shows those models as offline.

A health address can answer for one model, or list several:

```json
{
  "models": {
    "example-model": { "status": "ready", "activeSeats": 0, "freeRamGb": 24 }
  }
}
```

`status` is `ready`, `on_demand`, `busy`, `offline` or `insufficient_ram`. The router treats a missing status, or a word it does not know, as offline.

If you have several local models that are not in Ollama, the health address must name each one. An answer about one model can name it with `modelId`. The router shows all of these models as offline if it cannot tell which one an answer is about.

**Limits to know:**

- The router knows that a model is busy only when its server says so. Ollama does not report this, and neither do many simple health pages. The router can then answer `local` for a model that another job is using.
- If the server does not report free memory, the router warns you and does not guess.
- If OpenFlow runs in a container, "the same machine" means inside that container.

## Policy and receipts

The policy is saved in `.AppData/local-router-policy.json`:

| Setting | Default | Meaning |
|---|---|---|
| `mode` | `suggest` | Saved, but no part of OpenFlow acts on it yet. |
| `allowCheckRatingLocal` | `true` | Use local models rated `check`, with a warning. |
| `allowNotTriedLocal` | `false` | Use local models that nobody has rated for this kind of job. |
| `preferCostOrder` | cheapest first | Which price level to prefer when two cloud models have the same rating. |

A **receipt** is the record of one answer. The router saves one only when you ask it to. The page saves receipts for the live state only, not for pretend states. It keeps the newest 500 in `.AppData/local-router-receipts.jsonl`. A receipt holds the job settings, the answer and the reasons. It never holds your prompt, your files or a key. The reasons can repeat the labels and notes from your profile file.

## What we have tested

On 30 December 2026, unit tests passed for the decision rules, the profile file, the policy file, the status checks, the API and the page. They use pretend model servers. We have not yet used the router with a real model or a real job.
