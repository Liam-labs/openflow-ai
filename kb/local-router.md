# Local-first job router

A page that tells you whether a free model on your own computer can do a job, or whether the job needs a paid cloud model.

## What it does

You describe a job: what kind it is, how private it is, and how big it is. The router checks each model on your computer first. Then it gives one of five answers:

- **Local:** use a model on your computer. It costs nothing to run.
- **Hold, then local:** the model can load, but you must ask for it first.
- **Wait:** the local model is busy. The router tells you to wait, and does not suggest a paid model instead.
- **Cloud:** no local model fits, so it suggests a cloud model you have an API key for.
- **Refused:** nothing safe can do the job.

Each answer comes with its reasons, and with what would change it.

**It only gives advice.** It does not start a job, load a model or change the model an agent uses.

## Why you would want it

**Example:** you have fifty invoices to read. A local model you have tested does that well, so the router says **Local** and you spend nothing. Next you ask for a review of a large plan. Your local model is rated **Avoid** for that, so the router suggests a cloud model and says why.

**The problem it fixes:** without it, you guess. You pay for jobs that a free model does well, or you trust a local model with a job it does badly. If you do not run a model on your own computer, you do not need this page.

## What it needs

- A model that runs on your own computer, for example with Ollama.
- A **profile file** that describes your models and how well each one does each kind of job. Without it, the page shows made-up example models, with ratings that nobody has measured.
- For cloud suggestions, an API key for at least one provider. The router does not count a subscription sign-in.

## How to set it up

1. Open `/local-router` on your OpenFlow address.
2. Try a ready-made example under **Test a job**, and read the reasons.
3. Write a profile file for your own models. The [local router guide](../docs/local-router.md) has an example to copy.
4. Restart OpenFlow if you set a new file location, then reload the page.

## How to tell it is working

The page lists your own models, not the ones marked "(Example)". Test a job that you know your local model does well. The answer is **Local** when the model is loaded. If the profile file has a mistake, the page shows an error and gives no advice until you fix it.

**Private jobs:** mark a job **local only** and the router never suggests a cloud model. It relies on what your profile file says about data that leaves your computer, so that list must be right.
**What it stores:** your policy, and the last 500 saved receipts, in OpenFlow's private data folder. A receipt holds the job type and the reasons. It never holds your prompt or your files.
**Not yet proved:** we have tested the router with pretend model servers only. No real job has gone through it.
**Last checked:** 30 Dec 2026, from the code and its unit tests.
