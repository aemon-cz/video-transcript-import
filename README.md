# Video Transcript Import

Paste a video link and get a note with the transcript: TikTok, Instagram Reels, YouTube, X, Facebook, or a direct audio or video file. Videos without captions are transcribed from their audio.

## Read this first

- **We publish the service this plugin uses.** The transcripts are made by [Video to Text](https://apify.com/aemon/video-to-text-for-ai), an Actor on the Apify platform. Aemon wrote this plugin and also publishes that Actor, and earns money when it runs.
- **Payment is required.** Each import starts a run of the Actor in your own Apify account, and Apify charges that account for it. Apify has a free plan with a monthly credit; whether it covers your use depends on how much you import. Current prices are on the Actor's [Pricing](https://apify.com/aemon/video-to-text-for-ai/pricing) page. The plugin itself is free and MIT licensed.
- **Desktop only.** This version runs in the desktop app (Windows, macOS, Linux). It has not been tested on phones or tablets, so it does not load there.
- **An account is required.** You need an Apify account and its API token. Nothing works without them.
- **Network use.** The plugin talks to one host, `api.apify.com`, to start the run, wait for it and read its result. It sends the link you pasted, the options from the settings, and your token in the `Authorization` header. It sends nothing from your vault: no note text, no file names. The Actor then fetches the video from the platform you linked to. Apify's handling of your account data is described in [Apify's privacy policy](https://apify.com/privacy-policy).
- No telemetry, no ads, no code loaded from the network, no access to files outside the vault.

If you only need YouTube videos that already have captions, there are free plugins in the directory that read those captions directly, with no account. This one is for the links they cannot read.

## What you get

A new note (or text at the cursor). This one is a NASA Reel without subtitles, transcribed from its audio on 1 January 2027; the first paragraph is left out here:

```markdown
---
source: https://www.instagram.com/p/Dhk-vfAMfJD/
platform: instagram
author: NASA
title: Video by nasa
language: en
published: 2026-12-30
duration: 1:32
words: 260
---
[Open the video](<https://www.instagram.com/p/Dhk-vfAMfJD/>)

## Transcript

…

**0:24** In 2027, Artemis 3 will bring together three of the world's most powerful rockets, paving the way for America's return to the moon in 2028. Our people built the quick disconnects in the space here for Artemis 3. They helped repair launch pads.

**0:39** They've worked alongside industry to give our first moon-based missions every opportunity for success. Roman is about to begin her first full year of science, and on deck we have NeoSurveyor, Dragonfly, Rosalind Franklin, Viper, Skyfall, Moonfall, Promise, and more.

…
```

Video and words: NASA. Short lines are joined into paragraphs. On YouTube each time is a link to that moment; on other sites it is plain text. Speech recognition can mishear a word: the plugin does not correct the text.

## Set up

1. Create an Apify account and copy your API token from Apify Console: **Settings → API & Integrations**.
2. In the app: **Settings → Video Transcript Import → Apify token**. Create a secret there and paste the token as its value.
3. Optional: set the folder for new notes and the spending limit.

The token is kept in the app's secret storage (available from app version 1.11.4, which is why the plugin needs that version). The plugin's own settings file holds only the name of the secret. The token is read at the moment of a request and is never written to a note, a settings file or the console.

## Use

- **Create note from video link** (command palette): paste a link, press Enter. A note named after the video is created in your folder.
- **Insert transcript at cursor**: the same, into the note you are editing, at the place where the cursor was when you ran the command.
- If a link is selected when you run a command, it is filled in for you.

### The marker line

While a transcript for **Insert transcript at cursor** is on its way, the plugin holds its place with one line in your note:

```
%%video-transcript k3f9x2ab: on its way. If nothing arrives, delete this line.%%
```

It is a comment, so reading view does not show it. When the transcript arrives it replaces exactly this line, wherever the line is by then: you can go on writing above it, below it and on the same line, close the note, rename it or move it. Your cursor is put on the line below the marker.

- If the import fails, the plugin removes the line again, also in a closed note.
- If you delete the line, or copy it so that it is there twice, the transcript goes into a new note instead and a notice tells you.
- If you quit the app during a run, the line stays. Delete it; the run itself still finishes in your Apify account, and its transcript is under **Runs** in Apify Console.
- Undo right after the transcript arrives takes back the transcript (the marker line returns) and nothing that you typed.

A transcript that has been paid for is not thrown away: if it cannot be written into your note, the plugin makes a new note; if that fails as well, a notice that stays until you click it names the Apify run and dataset where the text is.

A short video takes well under a minute; a long one without captions takes longer. The plugin waits up to 15 minutes. After that the run still finishes in your Apify account and its result is under **Runs** in Apify Console. One import runs at a time.

If the connection fails while a run is being started, the plugin says so and does not start it again by itself. Look under **Runs** first: a second import of the same link is a second paid run.

## Settings

| Setting | What it does |
| --- | --- |
| Apify token | The secret that holds your token. |
| Spending limit for one import | Apify stops the run when its charges reach this amount. The default is one US dollar. |
| Folder for new notes | Created if missing. Empty means the top of the vault. Default `Transcripts`. |
| Timestamps | Start each paragraph with its time. |
| Spoken language | Leave on automatic unless detection gets it wrong. |
| Read on-screen text | Also list captions and titles shown in the video. The Actor charges for this separately. Off by default. |
| Open the note after import | On by default. |

## When it does not work

The plugin shows the reason in a notice.

- *Apify did not accept the token*: the secret is empty, mistyped or the token was revoked.
- *Refused for billing reasons*: the Apify account has no credit left or has reached its own limit.
- *This link could not be transcribed (PRIVATE)* and similar codes: the video is private, removed, needs a login, or is not a video.
- *No speech was found*: the video has music only. Turn on **Read on-screen text** if its message is written on the screen.

## Install before it is in the directory

The plugin has been submitted to the community directory only if you can find it there by name. Until then:

1. Download `main.js` and `manifest.json` from the latest [release](https://github.com/aemon-cz/video-transcript-import/releases).
2. Put both into `<your vault>/.obsidian/plugins/video-transcript-import/`.
3. Restart the app and enable the plugin under **Settings → Community plugins**.

## For developers

One file, `main.js`, plain JavaScript, no build step and no dependencies; what is in the repository is what runs.

```bash
node --test
```

79 tests (Node 20 or newer). They run the code against a stand-in for the app and for the Apify API, so they need no account and cost nothing. Three of the rows they use come from real runs of the Actor (the NASA Reel above, a NASA video on YouTube, and a NASA TikTok without speech). They check, among other things, that the token appears only in the request header and never in settings, notes, notices or console output, that existing notes are never overwritten, and that the marker is found again after the note was edited, closed or renamed.

## Licence

MIT, see [LICENSE](LICENSE).
