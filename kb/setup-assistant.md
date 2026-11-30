# Jack, your setup assistant

Jack is a helper built into OpenFlow. He lives in a channel called **Setup**, which the wizard creates when your first team starts. He answers questions about what OpenFlow can do and walks you through setting it up.

## What it does

Jack greets you, asks a little about you and what you want to use OpenFlow for, then helps with the rest of setup. He keeps his messages short and takes one small point at a time. In this version he mostly guides: he explains, recommends and points you to the right screen. The one thing he can do for you is save a short bio of you to your About you box, and only after you have read the exact text and said yes. He adds to what is already there and never replaces it. He is told never to ask for, show or store a password or key, and never to read your other channels. He changes no settings and edits no files.

## Why you would want it

**Example:** you finish the wizard and wonder whether you need Tailscale or your own domain to reach the dashboard from your phone. Instead of reading two pages, you ask Jack in a sentence, and he tells you what each one does and which one fits.

**The problem it fixes:** OpenFlow has many optional parts, and a new user cannot tell which matter. Jack answers in plain words and points to the screen.

## What it needs

A model to run on. Jack runs on whichever AI you connect: the wizard starts Jack on the same AI you chose for your first team. A subscription is enough. With no subscription, a DeepSeek key is the cheapest way (see [DeepSeek](deepseek.md)). Without a working model Jack cannot answer.

## How to set it up

You do nothing. When the wizard finishes starting your first team, it also creates the Setup channel and starts Jack. The wizard's last button then reads **Meet Jack, your assistant** and opens that channel. It happens once. If you delete the channel it does not come back.

## How to tell it is working

The Setup channel exists and Jack sends a short hello and asks about you. The Team panel shows him with the role **Assistant**. A strip of chips above his messages, on its own dark panel so it reads the same in the Dark, Light and Dark Orange themes, shows what is set up (owner password, phone access, your own domain, browser, shared memory) as On, Not set up or Skipped. Under the chips are three quick questions you can press. Inside any setup card's dialog, **Ask Jack about this** puts a question about that card in the Setup channel's message box and opens the channel. You read it and press Enter. If Jack stays silent, check that the AI you chose is installed and signed in, the same as for your first team.

**What leaves your machine:** what you type to Jack goes to the AI provider you chose, to be answered.
**Not yet proved:** no real Jack has answered on a real key yet. The channel, the hello, the opening button, the **Assistant** label, the status strip, the three quick questions and the **Ask Jack about this** link are built and tested, but not seen in a live install. Saving the bio to About you is written into his brief but has not been tried with a real model.
**Last checked:** 4 Nov 2026, from the code and its tests.
