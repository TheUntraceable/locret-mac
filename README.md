<h1 align="center">Locret</h1>

<p align="center">Private chat for AI models on your Mac.<br><b>Your models. Your Mac. Your key.</b></p>

https://github.com/user-attachments/assets/b2dc3536-122b-48d5-b38b-6f7661221798

You pick a model, download it once, then turn off the Wi-Fi. It still works.

Locret is a Mac app for chatting with AI models that run on your own machine. Every chat is encrypted, and it takes your fingerprint (or your Mac password) to open them. There's no account and no telemetry.

![The lock screen: a grainy 3D key above "Good afternoon. Your chats are locked."](docs/lock.png)

## What it does

- **Runs the models you choose.** Paste a Hugging Face link to a GGUF model and Locret tells you which version fits your Mac.
- **Takes files.** Images, recordings, PDFs and text files, if the model can read them.
- **Remembers.** It brings up things you said in past chats when they matter, and shows you what it used.
- **Finds chats by meaning.** Search "pay rise" and get the chat about your salary.
- **Talks back in your voice.** Record a few lines and replies are read aloud sounding like you, made on your Mac. Any reply can be saved as an audio file.
- **Takes calls.** Click Call and just talk. It works out when you've finished, answers in your voice, and stops when you cut in. Needs a model that can hear.
- **Seals chats.** Give a really private chat its own key, so it stays shut even while the app is open.
- **Goes incognito.** That chat is never saved.
- **Searches the web, if you let it.** Off unless you turn it on for a chat. More on that [below](#what-goes-online).

![A chat in Locret with headings, maths and a quote](docs/chat.png)

| It remembers                                                         | It finds things by meaning                                         |
| -------------------------------------------------------------------- | ------------------------------------------------------------------ |
| ![A reply showing which earlier chats it used](docs/memory.png)      | ![Search results matched by words and by meaning](docs/search.png) |
| **Your own voice**                                                   | **Your own models**                                                |
| ![Voice settings with recordings and speaking speed](docs/voice.png) | ![The models page with downloads in progress](docs/models.png)     |

<sub>Screenshots use made-up chats.</sub>

## How your chats are protected

The key to your chats is locked by keys made inside your Mac's Secure Enclave, a chip that never hands them over. Copy the files to another Mac and they won't open there, even with your password and your finger on its sensor.

You can still get back in if this Mac dies, but only if you set it up first: export a backup with a passphrase, or split a recovery key into shares and keep them in different places. **If you do neither and lose the Mac, your chats are gone.**

**What it can't protect you from:**

- Someone using your Mac while Locret is unlocked, or who knows your Mac password.
- Malware running on your Mac as you.
- Anyone who gets your backup and its passphrase, or enough of your recovery shares.
- Anyone who gets a reply you saved as audio. That's an ordinary file, not an encrypted one.

Nobody outside the project has audited it yet. If you find a hole, please report it privately through the repo's Security tab rather than in a public issue.

## What goes online

- **Hugging Face**, when you look up or download a model, or sign in there.
- **[Exa](https://exa.ai)**, only in chats where you turn on web search. It sees the searches the model writes and your IP address. Those searches can repeat words from the chat. Locret blocks ones that look private, but it can't catch everything. Each search is shown in the reply.

That's all of it.

## Build it

There's no download yet, so you build it yourself. You need:

- a Mac with Apple silicon
- the Command Line Tools or Xcode, with the macOS 27.3 SDK or later (`xcrun --show-sdk-version` prints yours)
- [Bun](https://bun.sh), and [Node.js](https://nodejs.org) 24 or 22.13 and later
- about 3 GB of free disk space

You don't need any accounts, keys or environment variables.

```sh
git clone https://github.com/TheUntraceable/locret-mac.git
cd locret-mac
bun install
bun run package
```

The app ends up at `dist/mac-arm64/Locret.app`. Drag it to Applications. The first build takes 5 to 10 minutes, because it downloads Electron, [llama.cpp](https://github.com/ggml-org/llama.cpp) and Apple's MLX shaders, and compiles the voice code.

It has only been tested on macOS 27.3. There is no model in the repo, so the app first asks you to install one from Hugging Face. How big a model you can run depends on your memory. Search by meaning (310 MB) and the voice (3 GB) are separate downloads inside the app.

## Work on it

After `bun install`, `bun run dev` is all you need. The first run does the same downloads and compiling as the first build, and later ones start in seconds.

| Command                | What it does                                                       |
| ---------------------- | ------------------------------------------------------------------ |
| `bun run dev`          | Runs the app with its own separate data folder                     |
| `bun run dev:insecure` | The same, without Touch ID. Only for testing, never for real chats |
| `bun run check`        | Types, lint, tests and a build                                     |
| `bun run screenshots`  | Takes pictures of every screen, using made-up chats                |

The two `dev` commands keep their data in `~/Library/Application Support/Locret-dev` and `Locret-dev-insecure`, away from the real app's.

With an SDK older than 27.3, the build skips the Dynamic Island helper and says so. The app runs without it, but `bun run package` refuses to finish.

It's Electron, React and TypeScript, with small Swift and C++ helpers. [CLAUDE.md](CLAUDE.md) explains how the code is laid out and the security rules that must not be broken.

## Licence

[MIT](LICENSE). The software Locret is built on keeps its own licences, listed in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt). The models you download have theirs too.
