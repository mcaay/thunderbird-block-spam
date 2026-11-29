# Block Spam for Thunderbird

A Thunderbird add-on that filters spam with two local lists and asks an AI only about mail from senders you have never written to.

## Problem

I've been getting more and more spam, especially in the form of "cold emails", which basically means unwanted offers.
Companies are learning to use AI to help them send more spam like this.
This results in more and more spam coming in.
It will only keep getting worse.

I have the technical possibility to connect AI to scan my emails and get rid of spam for me, but I don't want to let AI into my email accounts. Not only that - formally I can't even do this in my company account, because I get confidential emails from customers.


## Solution

The following solution solves this problem completely without letting the AI read confidential emails, as long as you agree with the following statement:

*"If it's the 1st time a private person or a company is messaging me, I don't accept that it can be confidential."*

If yes, you are free to use AI.
If not, you may still benefit from this plugin without the AI, but it will only solve the problem partially.

![[IDEA.png]]

This diagram is an obsidian canvas: [[IDEA.canvas]]

The rule everything else follows from: **the AI is consulted only when the sender is on neither list. The add-on never sends mail from a whitelisted sender anywhere on its own.**


## How it works

- **WHITE LIST.** Everyone you write to goes on the white list: the whole domain for a company (`betis.eu`), the single address at a public mail provider (`someone@gmail.com`). The list is learned from your sent mail, without AI.
- **BLACK LIST.** Senders you block, and senders the AI scored as spam. Their mail goes to the account's Spam folder.
- The folder that Thunderbird 153 calls **Spam** in English (Niechciane in Polish, Junk in older versions) is the one meant by "the Spam folder" here and in the add-on.
- **Unknown senders** (on neither list) are scored by the AI. A score above the cutoff blacklists the sender and moves the message to the Spam folder. Any other score leaves the message alone, and the sender is put on no list; only a digest of its address and domain is kept, so that a later verdict never blocks it.
- An address entry always beats a domain entry: a blocked newsletter address stays blocked inside a trusted company domain, and a trusted person passes inside a blocked domain.

Nothing is ever deleted. Every failure leaves mail where it is.


## Features

- White list and black list with addresses and domains, shared by all email accounts by default. You can switch to separate lists per account, or use both shared and per-account entries.
- White list learning from sent mail:
	- when you send a message from Thunderbird,
	- by watching the `sent` folders, which also catches mail sent from a phone or from webmail,
	- with a button that scans the entire `sent` folder to prefill the WHITE LIST in one go (without using AI). This pretty much guarantees that AI will never read confidential emails from your customers. You can limit the scan with a `start date` and an `end date`.
	- the correct `sent` folders are chosen automatically, and you can add or remove folders (e.g. if you have rules that split sent emails into different folders).
- Incoming mail is checked when it arrives, at startup and every 5 minutes, also when it was read on another device first. The check every 5 minutes is the safety net for what Thunderbird's own signals miss; it can be switched off under Settings, Incoming mail. When a message arrived is told by the time your mail server wrote on it, not by the date the sender wrote, so mail that arrived before you switched protection on is left alone even when the sender's clock runs fast.
- Mail moved to Spam is marked read, so the Spam folder shows no unread mail. Undo, and undoing the decision in the log, mark it unread again. You can switch this off under Settings, Incoming mail.
- Block Spam speaks English and Polish and follows Thunderbird's language. You can choose the other one under Settings, Advanced, "Language".
- Every account is protected until you untick it under Settings, Incoming mail. Block Spam then leaves the new mail of that account alone: it is never checked, sent to an AI service or moved. The same holds for a folder you remove from the monitored folders there, from that moment on, also for its mail that is being checked then. Mail that was already in a folder when you add it to the monitored folders, also with an import, stays where it is: only mail that arrives there afterwards is checked.
- Block and trust a sender in one step, see [Block and trust](#block-and-trust):
	- with the buttons of the toolbar popup, for the selected messages,
	- with the "Block Spam" entry in the context menu of the message list,
	- with keyboard shortcuts (`Alt` + `B`, `Alt` + `W`, with `Shift` for the whole domain),
	- from the log, where every decision has a button that undoes it.
- Forwarded mail and copies are judged by their original sender, never by the mailbox that forwarded them.
- Use your AI subscriptions or use AI via API, see [AI services](#ai-services).
- Use AI decision models instead of LLMs. They are much cheaper and faster, and they can return nothing but a score.
- AI returns only a probability value that the email is spam, nothing else - the value is between 0.00 and 1.00 (always only 2 decimal digits).
- You can modify the cutoff point - by default the cutoff is 0.85, meaning any probability above this value will classify the email as spam.
- Connect multiple AI subscriptions or keys as fallback (when your limits run out on the main one, the next one keeps AI functioning).
- An editable prompt, with a button that restores the default.
- **Observation mode:** decisions are computed and logged, but no message is moved, also not out of a screening folder, and the AI adds nothing to the black list. The recommended way to try Block Spam first with peace of mind, or a model, a prompt or a cutoff before trusting them.
- A log of the last 5000 decisions, with a filter and a search by sender or subject. Each row names every AI service the message was sent to, also for a test and also when the decision was then not made, for example because protection was switched off meanwhile. A service whose connection failed before it answered is named after "Delivery not confirmed" instead. When Block Spam was stopped while a service had the mail, the row says that the delivery was not confirmed and names only the service and the time. When Thunderbird cannot read the headers or the recipients of a sent message, mail from unknown senders of that account waits for up to three checks, and then the Log says so. Each decision can be undone in its row: "Trust domain" or "Trust address" puts the sender on the white list and moves the message back to the Inbox, "Block domain" or "Block address" does the opposite, and "Show message" opens the message itself. These act only on the message the decision was about, never on another one with the same Message-ID: when Block Spam cannot tell which one it is (a decision logged by an earlier version that shares its Message-ID with another message), nothing is moved and the row says to move the message by hand. A message without a Message-ID, or with one too long for the log to keep, is looked for where the decision left it; when two messages there look the same, nothing is moved either. Undo leaves alone an entry that was changed since and says so. A test of a message in an account kept away from AI services sends nothing, and its row says why. A decision that Thunderbird could not store is stored with the next check, and its message is not decided again in the meantime. Message bodies are never stored. Clear empties the log and removes the popup's last command with it; its dialog also lets you forget the senders whose mail passed, whom an AI verdict otherwise never puts on the black list.
- "Test AI on selected messages" in the toolbar popup, to tune the prompt and the cutoff on real mail: up to 50 messages at a time, after a confirmation that says how many and which services would get them, with the host of each one that does not run on this computer. They go to those services in the order the confirmation named them, and to no other: one added, changed (also its model) or switched off after the confirmation is left out.
- Export and import of the lists, the settings and the AI services (without keys), to move to another computer.
- A settings page that looks and works like Thunderbird's own Settings, in the light and the dark theme, in English and in Polish.


## Extra features for non AI usage

- create an extra folder on your email accounts and select it as the "screening folder" - this folder acts as something between `inbox` and `spam` - if sender is not on the white list and not on the black list, and no AI is used, put the email to this folder
    - this is so that `spam` always means "useless junk", and e.g. `screener` means "maybe junk, maybe not"
    - when a sender is added to the white list, their messages move from the screening folder to the Inbox, except one that your mail server says was not sent by that sender or that also names another author who is on a list
    - only mail that arrived after the folder became the screening folder moves, and nothing moves while protection is off (the first check after you switch it on again moves it); messages that were in the folder before you chose it stay where they are (the line under the menu says how many there are), and Trust on such a message still moves it; the Archives, like the Inbox, Sent, Spam and Trash, cannot be a screening folder, and neither can a saved search


## Settings

- if no AI service is set up, or all of them failed or ran out, and the sender is not on the white list and not on the black list, where to put the email?
    - default: leave it in the `inbox`
    - `spam`
    - the screening folder (the folder of each account is chosen right under this option, and only while it is chosen)
- cutoff point - probability score above which the email will be classified as spam by AI
- whether new entries are shared by all accounts or kept per account
- public domains: the list of mail providers where each address is a different person. A list is built in, and you can add or remove domains.
- forwarding mailboxes, see [Forwarded mail](#forwarded-mail)


## Install

Requires Thunderbird 153 or newer.

1. Build the add-on (see [Build](#build)) or take `block-spam-<version>.xpi` from a release.
2. In Thunderbird open Add-ons and Themes, click the gear menu and choose "Install Add-on From File".
3. The settings page opens. Protection is off after installation.

### First steps

The Overview of the settings page lists three steps, each with its button. Until the first one is done, the toolbar popup says "Setup is not finished" and leads there.

1. **Scan your sent mail.** The button starts the scan in place and shows its progress. This puts the people you already write to on the white list. The step is done when a scan has run to its end and read your sent mail up to today, so without an end date in the past; Block Spam remembers which accounts and Sent folders it read. A start date is your choice of how far back: mail sent before it is not read, so people you last wrote to before that date count as unknown senders and their mail goes to the AI services, and the Overview says so. People you write to or trust by hand in the meantime go on the white list too, but they do not stand in for the scan. A mail account or a Sent folder that you add later is scanned by itself, from the same start date, and the account is protected once that scan has finished; until then none of its mail is checked, sent to an AI service or moved. When an AI service is on, Block Spam then says once, in a notification and on the Overview, that the mail of that account from unknown senders goes to the AI services, with a button to its switch "Ask AI services about mail from unknown senders": the first time the account can send, also when an earlier scan read only some of its Sent folders or when its unread Sent folder is removed. An account whose mail went to the AI services before, and that waits again because a new Sent folder came, is not announced. If that scan fails or is cancelled, the Overview names the account and offers to scan again or to protect it without the scan. Block Spam reads the Sent folders as Thunderbird has loaded them: "When getting new messages for this account, always check this folder" in a folder's Properties loads it with every check. So when a Sent folder of an account gives a scan no message, also while another Sent folder of it gave mail, the account does not count as scanned and nothing that waits for the scan is switched on for it: the Overview says "No sent mail was found" (with the folder, when another one gave mail), and you can open the Sent folder, wait until it has loaded and scan again, or protect the account without the scan. A folder kept on this computer (Local Folders, a POP3 account) holds what Thunderbird shows, so an empty one counts as read. After an update from a version that did not remember which accounts a scan read, every account is scanned again by itself in the same way; mail that arrives meanwhile is handled when that scan has finished.
2. **Optional: add an AI service.** The button opens the AI pane on the list of services to choose from.
3. **Switch protection on.** Mail that arrived before protection was switched on is never touched. If an AI service is on, or mail without an AI verdict is set to be moved, before the scan was run or while a scan is still running, Block Spam asks first and offers to scan or to wait: until the scan, the people you already write to count as unknown senders, so their mail would be sent to the AI service or moved. The same question is asked when you choose to move mail without an AI verdict while protection is on already; that choice then waits for the scan as well. Choose that and you can leave: protection switches on by itself when the scan has finished, also when the settings page is closed by then, and a note under the switch lets you call it off. If the scan is cancelled or fails, the page says that protection was not switched on and why.

Consider ticking **observation mode**, the option right under the protection switch, first and watching the log for a few days. It can be ticked before protection is on. Mail from unknown senders still goes to your AI services then, so that their scores can be logged.

The state of protection is shown in the same words everywhere: under the name of the add-on on every pane of the settings page (a click on it opens the Overview), in the popup, and as the tooltip of the Block Spam button in the toolbar. It is one of: Off, "Switches on after the scan", On, "On, observing only", "On, 2 problems", "No mail account", "Data problem". Once protection is on, the Overview also shows the time of the last check, today's figures and whether the AI services work. When something needs you (a rejected key, accounts without a Spam folder), there is one warning per cause, each with a button that leads to the fix; accounts or services that share a cause are named together. You do not have to open anything to notice: the Block Spam button in the toolbar gets a badge and its tooltip counts and names the problems (its label stays "Block Spam"), and a desktop notification tells you once when an AI service first needs attention.

The settings page opens from the toolbar popup (Settings), or from Add-ons and Themes.


## Block and trust

All of these do the same two things: put the sender on a list and move the message (Block to the Spam folder, Trust back to the Inbox from the Spam folder or from a screening folder).

- **Toolbar popup.** Select one or more messages and click the Block Spam button in the toolbar. For one message the popup says which list entry decides its sender and what Block Spam decided about the message, with "Block address" and "Trust address" and a quieter pair for the whole domain. Afterwards it says what was added and offers Undo.
- **Context menu.** Right-click a message in the message list and choose Block Spam.
- **Keyboard shortcuts:**
	- `Alt` + `B` ⮕ add the address to the BLACK LIST and move the message to the Spam folder
	- `Alt` + `Shift` + `B` ⮕ add the domain to the BLACK LIST and move the message to the Spam folder
	- `Alt` + `W` ⮕ add the address to the WHITE LIST and move the message back to the Inbox
	- `Alt` + `Shift` + `W` ⮕ add the domain to the WHITE LIST and move the message back to the Inbox
	- On macOS `Alt` is the Option key, and the settings page shows the keys as `⌥B` and so on. All four can be changed in Thunderbird under "Manage Extension Shortcuts".
	- A key on its own, such as `B`, cannot be a shortcut: Thunderbird allows that only to add-ons with full access to Thunderbird and your computer, and Block Spam never asks for it.
- **Log.** Settings, Log lists every decision. The button in a row undoes that decision, and the row offers Undo for the button itself. A click on one of the last decisions in the popup opens that entry in the log.

**Undo.** Every block or trust made by hand can be taken back: the popup shows the last command at its top with Undo, also when the command was made with a shortcut or from the context menu, until it is undone, dismissed or replaced by the next one. Undo restores what the command changed on the lists, unless an entry was changed again since (that one is left as it is, and the popup says so), moves the messages back, and the popup then says which list the sender is on again and where the message is. A message found more than once is not moved back, and the popup says to move it by hand. A block, a trust or an Undo whose change cannot be stored leaves the lists as they were and moves nothing, so that it can be tried again.

The pane Settings, Block and trust lists all of these ways with the current shortcuts.

With the **Smart** setting (on by default) the whole-domain variants handle a company as a whole domain and a sender at a public provider by address.

Your own domain (the domain of one of your addresses, when it is not a public provider) is never put on the black list, because that would cut off your colleagues and your other devices: the domain variants then block only the address and say so, the Log never offers it, and the Lists pane refuses such an entry.

When your mail server says that a message was not sent by its sender (DMARC failed) and that sender is on your white list, somebody else used the address. Block then only moves the message to Spam and says so, and the sender stays on your white list; the Log row of such a message offers "Move to Spam", which does the same. Block and the Log row do the same when the headers of a message from a sender on your white list cannot be read.

When your mail server says that a message was not sent by its sender and that sender is on neither list, Block only moves the message to Spam and puts nobody on the black list, because the sender's real mail would then go to Spam too; "Block … anyway" in the popup and in the Log row of the message puts the sender on the black list on purpose.

When the AI scored a message as spam and your mail server says that it was not sent by its sender, the Log row of the message offers "Move to Inbox", which moves only the message back and trusts nobody. "Trust domain" stays next to it; its tooltip, like that of the popup's trust buttons for that message, says that trusting the domain also keeps forged mail from it out of Spam.

Block on a message from one of your own addresses, which somebody may have forged, only moves it to Spam, and its Log row offers "Move to Spam": your own address is never put on the black list, and your own copies in Sent, Drafts, Templates and the Outbox stay where they are. An AI verdict on such a message moves it the same way, and a black list entry for one of your addresses, from an import or an earlier version, is removed at the next check.

A message whose From names several senders is decided by the first one, unless another one is on a list while the first is not, or one is on the black list and another on the white list, in whatever order: whom it is from is not clear then, so it stays where it is, is not sent to an AI service, and nobody is put on a list.

With "Trust senders whose mail an AI service let pass" on (Settings, AI, Privacy; off by default), the address of a sender goes on the white list, marked as added by the AI, when a second message of that address passed, and each of the two came from it directly (not forwarded, not from a service that carries other people's messages or a mailing list), was verified by your mail server and was read with its text. The first message that passed puts nobody on it, and an earlier message that passed without all of that does not count as the first one. Its domain never does. Its next messages then stay on this computer and are no longer checked, so a sender that got through stays in your Inbox until you block it. "Block" in the Log row of that message takes it back: the address moves to the black list.


## AI services

The settings page calls a connection to an AI an "AI service" (the specification and the code say "access point"). Settings, AI lists them. To add one, choose it from the grouped menu: the line under the menu says what it is and links to the page where you get a key, or to its documentation.

AI services are tried from top to bottom and the first valid score is final. When one fails, the next one is tried, except after an answer that was cut off: that message then goes to no other service, because it would most likely cost as much there, and it is handled as mail without an AI verdict, with the reason in the Log. When one runs out of quota it is skipped for a while, which is how a second subscription or key takes over.

| Type | Use it for |
|---|---|
| Decision model (System One) | Jev (TypeSafe), Cloudflare Clef, OpenRouter Decisions, local basal and Bielik-One |
| OpenAI Decisions | `gpt-6-luna` with an OpenAI API key |
| Chat model (OpenAI-compatible) | OpenAI, Gemini, OpenRouter, Ollama, LM Studio, any custom URL |
| Claude (Anthropic) | Claude with an API key |
| ChatGPT plan | ChatGPT Plus, Pro and Business, by signing in |

Through OpenRouter, which provider gets the mail and whether it keeps it follows your OpenRouter privacy settings: allow only providers that do not log or train on prompts.

Requests to Claude ask for at most 16,000 output tokens, so that one message cannot run up a bill. A chat model service learns which limit its server accepts when it is tested, with the built-in sample: 16,000 tokens, else 8,192, else none, because some servers refuse a limit above what their model can give. Your mail then goes with that limit. Until a service was tested, requests to OpenAI's own API (the OpenAI preset, or any service at `api.openai.com`) ask for at most 16,000 tokens and other services get no limit; saving a new address or model tests it again. An answer that was cut off counts as a failure of the service; when the built-in sample is cut off too, the service gets no more mail until you edit it and press "Save" or its Test passes. Set a monthly spend limit for each key at the provider: the editor says so under the key of a service that is not on this computer.

Automatic scoring sends at most 300 messages an hour and 2,000 in 24 hours, so that a flood of mail cannot run up a bill. Above that it pauses: mail from unknown senders is handled as mail without an AI verdict, the Overview and the popup say until when, the Overview also which limit was reached, and the Log names the limit for each such message. "Test AI on selected messages" still sends the messages you confirm.

Addresses must use `https`. Only `localhost` and `127.0.0.1` may use `http`. An address names one server, so a `*` in its host is not accepted. A new address may not contain a user name, a password, a query (`?`) or a fragment (`#`): the key goes in the key field. An export keeps the address as you entered it, so a key never belongs in its path either; the editor says so under the address. A saved key stays with the host it was entered for: when you change the address to another host, enter the key for that host. "Load models" in the editor lists the models of a chat service, also before the first save; a long list has a search field under the menu, and "Other…" lets you type any model. If you then close the editor without saving, every permission it asked for goes back, unless a saved service or another open editor needs it. Each service has a Test button that scores a built-in sample email, and a service is tested once each time it is saved. A service that stopped working says in its row what to do about it. When a request fails in a way that does not depend on the message (a key that is refused, an address or a model that does not exist, an answer without a number), the service is tried once with the sample; when that fails too, it gets no more mail until you edit it and press "Save" or its Test passes, and switching it off and on does not change that. A score counts only as a number in the text of the answer, and only while the service that gave it is still switched on and unchanged: a message whose service you switch off or edit while it answers is decided again. An answer that asks to use a tool, with your mail or with the sample of Test (also the test right after you save), stops the service at once until you edit it and press "Save": a later Test that passes, an answer to a request that was still on its way, switching it off and on, and signing in again do not change that, and the Test says so.

The consent dialog names the exact address a service sends mail to, its port and path included (for a chat model it ends in `/chat/completions`), and agrees to that address and that kind of service only. A service at another port or path of a host you allowed, or of another type, for example one from an import, sends nothing until you edit it and press "Save". An imported address with a query (`?`) or a fragment (`#`) arrives switched off: check it in the editor and save it. When you agreed to your services before Thunderbird itself asked for the permissions to share personal communications and personally identifying information, the Overview offers "Allow in Thunderbird", so that Thunderbird shows that consent and you can withdraw it there; mail is sent meanwhile. If you decline in Thunderbird's prompt, sending stops, and each service says how to allow it again: edit it and press "Save". Save in an editor sends nothing when the service was changed meanwhile in another window or by an import: open it again. A Save, a switch or a new order that cannot be stored changes nothing: the services go on as they were, and you can try again. After an update from version 1.0.5 the services you had keep working, because each one was saved through its consent dialog; on any other profile, for example one restored only in part, a service whose agreement is missing sends nothing until you edit it and press "Save".

### Use your AI subscriptions

- **ChatGPT Plus, Pro, Business:** choose "ChatGPT" under "Subscriptions" and continue with ChatGPT. This is OpenAI's official plan usage for open-source local apps. You sign in on OpenAI's page, no API key is involved, and the requests count against your ChatGPT plan. You can review and limit the usage in [ChatGPT settings](https://chatgpt.com/settings/usage). If the sign-in tab does not finish by itself, open the sign-in address in any browser and paste the address you were redirected to into the settings page. When a sign-in is refused after OpenAI opened its session (another account, or plan use not allowed), Block Spam ends that session at once; if OpenAI does not confirm it, the page says so. A sign-in that loses plan use later sends no mail and asks you to sign in again; when OpenAI does not confirm that its session ended, Block Spam keeps it until you sign out, remove the service or use Reset, which end it and say so when OpenAI still does not confirm it. Signing out also stops a request that was about to go, and ends the session of a renewal that ran at that moment. When OpenAI does not confirm that a session ended after you sign out, remove the service or replace it with an import, the page says so, and Block Spam keeps that session only to end it: it asks OpenAI again when Thunderbird starts, when you remove the service and at Reset, and never exports it. A new ChatGPT service is called "ChatGPT plan", the next ones "ChatGPT plan 2" and so on: the address you sign in with is shown in its row and its editor, never in its name, which the Log and an export carry. The consent dialog names the address your mail goes to (`https://api.openai.com/v1/responses`) and the host of the sign-in (`auth.openai.com`); its "Learn more" says what a sign-in sends so that OpenAI recognizes your account. Before you remove Block Spam, remove this service or use Reset: that ends the sign-in at OpenAI, removing the add-on alone does not; the consent dialog and the editor of the service say so too. Signing in on the tab keeps you logged in at OpenAI inside Thunderbird; "Open in my browser instead" does not. Signing out, removing the service, replacing it with an import and Reset end the sign-in of Block Spam, not that login, and the page says so after each of them: to end it, remove the cookies of openai.com and chatgpt.com under Thunderbird Settings, Privacy & Security, Web Content.
- **Claude Max, Ultra and Team** include monthly API credits (Max 100 USD, Ultra 200 USD, Team per seat). In Claude, under Settings, Billing, link a Claude Console organization, create an API key in it and add the service "Claude (Anthropic)" under "API". See [Monthly API credits](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans).
- **Claude on plan limits, including Pro:** only the official Claude Code program may draw on plan limits, and Block Spam never handles Claude sign-in tokens. You can run a local bridge yourself that wraps your signed-in `claude` program behind an OpenAI-compatible URL, for example [claude-code-openai-wrapper](https://github.com/RichardAtCT/claude-code-openai-wrapper), and add it as an "Other provider" service. Claude Code is an agent that can read files, run commands and fetch web pages. Run the bridge with all its tools switched off (no allowed tools, no permission bypass), because the text of mail from strangers reaches it. That setup is yours and Anthropic's terms for Claude Code apply to it.
- **Google:** create an AI Studio API key and use the Gemini preset. Google does not permit third-party use of its consumer plans. With a free key Google may use the mail to improve its products and people may read it: use a key of a project with billing enabled.

### Decision models and LLMs

A decision model can answer with nothing but a probability, so the content of an email cannot make it do anything else. It is not immune to manipulation of that score: an email can still be written to look harmless. The same is true for LLMs here, because the add-on accepts only a number from them as well: they get the email marked as untrusted data, between markers with a new random value for each request, with fixed instructions never to follow instructions inside it and never to use tools, and an answer that asks for a tool counts as a failure of the service, which then gets no more mail until you edit it and press "Save". Use a plain model, without tools or connectors to mail, files or the web, because the text of mail from unknown senders goes to it; the editor and the consent dialog say so too. A wrong score has one of two outcomes: a spam message that stays in the Inbox, or a legitimate sender whose domain (or address, at a public mail provider) goes on the black list, so that its later mail goes to Spam without being scored. The log shows every such decision, and "Trust domain" or "Trust address" in its row takes it back. A sender is put on the black list this way only when nothing shows that the From address was forged, see [Privacy and permissions](#privacy-and-permissions).

Decision models are much cheaper and faster, but less accurate. In the only benchmark found ([Polish and English](https://basal.si5.pl/benchmark/), published by the author of basal) decision models reached 62 to 85 percent accuracy and LLMs 98 to 99 percent. Use observation mode first.

### Local servers

Local servers reject requests from add-ons unless told otherwise. The editor of a service on this computer shows the add-on's origin (`moz-extension://...`) with a button that copies it.

- **Ollama:** start it with `OLLAMA_ORIGINS` set to exactly that origin, as the editor shows it. A pattern for every add-on would let any other add-on use your model too.
- **basal:** pass the origin to `basal-serve` with `--cors-origins`.
- **Other servers and bridges:** allow that origin in their CORS setting.

### What the AI receives

While mail is filtered, only this, and only for senders on neither list; a message you score yourself as a test is sent whoever sent it, unless its account is kept away from AI services, it is a forward or a reply that you keep on this computer, or it is encrypted:

```
From: <address of the sender>
Reply-To: <its addresses, if present>
To: <addresses of the recipients>
Subject: <subject>
Date: <date>

<plain-text body, first 20,000 characters>
```

The address fields go without names, only the addresses. In the subject and the text, links go without what follows `?` or `#` (naming a host the removed part leads on to), and one-time codes, numbers of six or more digits and strings that look like tokens are replaced, so that codes and reset links stay on this computer. The text is the one Thunderbird shows you: of a message with an HTML version, that version as plain text. It goes as the sender wrote it, so within the limit it can hold names, signatures and quoted earlier messages. Attachments, remote content, other headers, other messages of your mailbox and the lists are never sent. Encrypted mail is never sent: of a message with an encrypted part or an OpenPGP block in its text, only its addresses, subject and date and the text outside them go, read without decrypting anything, and a message whose text is all encrypted stays where it is. When Block Spam cannot tell whether a message is encrypted, because Thunderbird does not give its headers, its structure or the text around an encrypted part, the message is not sent: Block Spam tries again at the next two checks, and then it stays where it is. When only the text of a message cannot be read, Block Spam tries again at the next two checks and then sends the message without its text, so only the sender, Reply-To, To, the subject and the date: a verdict of spam then moves it to Spam, but puts nobody on the black list, and a message that passed puts nobody on the white list. A message larger than 5 MB, or whose headers give different formats, is scored without its text at once, in the same way. The service also receives your prompt, with every message and with the built-in sample email it is tested with, also right after you save it.

Unknown senders are everyone you have not written to, also shops, banks and services you use: each of their messages is sent, because a sender whose mail passes is put on no list. To keep a sender's mail on this computer, trust it; the Log offers "Trust address" or "Trust domain" next to "Block" for mail that passed. Or tick "Trust senders whose mail an AI service let pass" under Settings, AI, Privacy (off by default): when your mail server verified such a sender and its second message passed too, its address then joins the white list by itself, so that its next messages stay on this computer and are no longer checked, and blocking the sender takes that back. Replies in conversations with you or with people you trust stay on this computer when Block Spam finds the message they answer in Thunderbird: "Never send replies in conversations with me or with people I trust to AI services" under Settings, AI, Privacy is on by default, also after an update from version 1.0.5, and a reply from an unknown sender to a message you wrote, or to a message of a sender on your white list whose From your mail server did not fail, then stays where it is. Block Spam finds your message by the reply's In-Reply-To and its newest 30 References, in the account of the reply and in the Sent folders of your other accounts, also when the reply's From holds no address, and so does a test of selected messages, which then does not send such a reply either. While that switch is on, a reply from an unknown sender to a message of somebody on your white list (in any folder of the reply's account, and not one your mail server says was forged) stays where it is in the same way, and nobody is learned from it: the Log says that it answers a sender on your white list and offers Block, with Trust next to it. A message you sent from another device (a phone, webmail) is found once Thunderbird has loaded its Sent folder: "When getting new messages for this account, always check this folder" in the folder's Properties loads it with every check. A reply whose original message is not found waits for the next two checks and is then scored like other mail from unknown senders; tick "Also keep replies whose original message is not found" under "Never send replies in conversations with me or with people I trust to AI services" (off by default, and counting only while that switch is on) to keep such replies here too, at the cost that spam posing as a reply then also stays, and the Log offers Block for it. A test of selected messages keeps such a reply too while both are on, and asks both again right before each request. The consent dialogs say how these switches are set. Untick "Never send replies in conversations with me or with people I trust to AI services" to have such replies scored.


## Forwarded mail

Spam that reaches you through another mailbox's automatic forwarding or copy rule is treated exactly like spam sent directly.

- If a forwarded message shows the **original author** as its sender (alias, server redirect, copy rule, Gmail forwarding), nothing needs to be configured.
- If it shows **the mailbox that forwarded it** (for example an Outlook or Exchange "Forward" rule, or Google Groups), add that mailbox once under Settings, Advanced, Forwarding mailboxes. Block Spam then finds the original sender in the message and never passes on the forwarding mailbox's own trust.
- The original sender is read only from what the forwarding mailbox writes: an X-Original-From or X-Original-Sender header, the block of header lines at the top of the forwarded text or right after a forward line such as "---------- Forwarded message ----------", "-------- Original Message --------" or "Begin forwarded message:" (also in other languages), or the attached message of a forward sent as an attachment (its only attachment, with the same subject), never from prose or quoted text further down. The label of the sender is known in common languages (From:, Od:, Von:, De:, Da:, Van:, Från:, Fra:, Lähettäjä:, Feladó:, От: and others); more can be added under Settings, Advanced, Forwarding mailboxes.
- When the forwarded message names more than one original sender, every one of them is looked up: when one of them is on a list and the first is not, or one is on the black list and another on the white list, the message is not sent to an AI service and stays where it is, as for a message with several senders in its From. Here and in a From of several senders, a forwarding mailbox counts as a sender too, unless it is the one that forwarded this message.
- When the AI scores such a message as spam, it goes to Spam, but its original sender is never put on the black list, because your server checked the forwarding mailbox, not the original sender. The Log says so. For the same reason a forward that passed never puts anybody on the white list. An original sender on your white list stays trusted, as long as your server does not say that the forwarding mailbox did not send the message.
- When the original sender cannot be found, the message is scored like mail from an unknown sender. Under Settings, Advanced, Forwarding mailboxes you can choose "Never send it to an AI service" instead: such a message then stays where it is, and the Log says why.
- When you add a mailbox that your white list trusts, its mail stayed on this computer until then. The pane says that from now on a forward whose original sender is not found goes to your AI services, with the button "Keep such forwards on this computer", which makes that choice for you.


## Privacy and permissions

- What leaves the computer: the text shown under [What the AI receives](#what-the-ai-receives) with your prompt, only to AI services you added, only for unknown senders, plus messages you explicitly score as a test. A message whose From field holds no address has no sender to look up, so it counts as mail from an unknown sender; when an address can still be found in it, that address is looked up on your lists first. Besides scoring mail, Block Spam contacts only the AI services you added: to test them with a built-in sample email (also right after you save one), to load their models and, for a ChatGPT plan, to sign in and keep the sign-in. None of this carries your mail, and no usage data is collected. Every request, also one that scores mail, names Thunderbird and carries the add-on's address, which holds a random identifier of this Thunderbird profile: the same for every service, it changes only when Block Spam is installed again. Mail stays on this computer only when every AI service that may get it runs here, the model behind it included: the next service in the list gets the mail when one does not answer, and a local bridge to a cloud service sends the mail on to that service. The question before "Test AI on selected messages" names every service the mail can go to, in the order they are tried, each with its host, or "this computer" for one that runs here, and says, while "Never send replies in conversations with me or with people I trust to AI services" is on, that replies to your own messages are not sent.
- With more than one account, the consent dialog of a service names the accounts whose mail can go to it. To keep the mail of one account away from AI services, untick "Ask AI services about mail from unknown senders" under its name on the Incoming mail pane: its mail from unknown senders is then handled as mail without an AI verdict, and its lists work as before. A test of selected messages leaves its messages out too, and the question before it says how many. The Overview names such accounts under "Privacy".
- When forwarded mail whose original sender was not found went to AI services in the last 7 days, the Overview says how many messages and which forwarding mailbox sent them, with a button to Settings, Advanced, Forwarding mailboxes: add the label that mailbox writes, or choose "Never send it to an AI service". A change there ends the warning for what came before it.
- The Overview says this in short under "Privacy", with the details under "Learn more".
- Lists, settings and the log are stored locally in the Thunderbird profile; of them, only the prompt goes to your AI services, with the mail and with the sample email. API keys and sign-in tokens are stored there unencrypted. They are never written to the log and never exported. An export file lists everyone you write to: keep it as private as your mail. The address of a service is exported without a user name, a password, a query or a fragment; a service whose address held one comes switched off in the file, and the Backup pane says how many. An address that is then not valid (not `https`, `http` to another computer than this one, a `*` in its host, or a placeholder such as `<account id>`) is left out, with its service switched off: enter it again after the import. "Download the raw data…", which the Overview offers when stored data is damaged, holds only the settings, the lists, the AI services without their keys and sign-ins, and the log, and leaves out such an address too.
- Required permissions: see your accounts and folders, read messages, move messages, mark messages read (for mail moved to Spam), the compose window (to learn recipients when you send), storage, alarms, notifications, and the context menu entry.
- Where Thunderbird asks for permission to share personal communications and personally identifying information, Block Spam asks for both with the first AI service. If you withdraw either in the Add-ons Manager, nothing is sent any more and the Overview says to edit the service and press "Save" to allow them again.
- Optional permissions, asked for when a feature is first used and given back when nothing needs them any more: creating a screening folder (until the folder is made), the host of each AI service (until the last service on that host is removed), and reading the sign-in redirect for the ChatGPT plan (until the sign-in has ended).
- Settings, Advanced, "Reset everything…" deletes everything Block Spam keeps, ends ChatGPT sign-ins and gives back the permissions. When OpenAI does not confirm that a session ended, the page names the service afterwards, as when you remove one, and so does "Replace everything" for the services it replaces. An export carries which accounts you keep away from AI services, what happens to forwarded mail whose original sender cannot be found, whether replies in conversations with you or with people you trust are sent, whether replies whose original message is not found are kept here and whether senders whose mail an AI service let pass are trusted. Before "Replace everything" an import shows what the file holds: each AI service with the host its requests really go to (the fixed address of ChatGPT, Anthropic and OpenAI decisions, whatever the file says) and its model (and the model of the service here it replaces, when that differs), what it does to public mail providers (those it treats as company domains, whose senders are then trusted or blocked as one domain, those it adds, Smart switched off, and its entries that trust or block a whole provider), which accounts it counts as scanned and which it keeps away from AI services, whether it starts moving mail without an AI verdict or switches observation mode off, the forwarding mailboxes it adds (marking those its white list trusts, whose mail is then judged by the original sender), the Sent folders the white list is no longer learned from, the folders whose new mail it starts to check and the screening folders it sets (messages already in them stay where they are), each by account, as the import takes them. An import applies the folder rules of the settings page (a saved search, a unified folder or a tag is on no list), skips a black list entry of your own domain or of one of your own addresses, which the Lists pane refuses too (your own domains are decided by this computer, whatever the file says about public mail providers), and names what a merge added. A file with more entries or other items than an import takes is refused before anything is shown. The result of an import and its Undo come first, and it names at most 20 skipped items and counts the rest. "Replace everything" takes over the file's choices to keep mail away from AI services for the accounts found here and never undoes such a choice made here, also while the import runs; a merge leaves them as they are. When two accounts here have the same address, a choice of the file to keep it away from AI services applies to both, and its entries, folders and scan are skipped and named in the report. A service here that is held because it asked to use a tool passes its hold to the file's service of the same type, address and model: it gets no mail until you edit it and press "Save".
- "Clear log…" deletes the logged decisions. Block Spam still keeps digests of the senders whose mail passed, so that a later AI verdict never blocks them, unless you tick "Also forget the senders whose mail passed" in its question; "Reset everything…" removes them too.
- The add-on does not check SPF, DKIM or DMARC itself, does not look at attachments, does not set Thunderbird's junk flag and does not process mail that arrived before protection was switched on. It reads what your mail server found, and only what the server of your account wrote: Block Spam learns which server that is from the mail of people on your white list, at three or more domains on three or more days (until then a message the AI scores as spam goes to Spam, nobody is put on the black list, and the Log says that the server is still being learned), and only from a header of a server that the Received lines of your own server name, read down to where the message came in by the address your server recorded for the sending host, never by the name that host gave itself, so that a header that came with a message teaches nothing; mail from your own addresses and your own domain, which often stays inside your server without such a header, does not count. While one of the last messages it learned from carries no such header, it takes no server for the one that writes them; once it learned that your server writes no such header, forged headers never change that. After you move your mail to another provider, Settings, Advanced, "Learn the server again" learns it anew, and forgets the sent messages that still waited for it. This relies on your server writing its own header and removing the headers in its name that a message arrives with, as the standard for these headers asks of it. When the AI scores a message as spam, the sender goes on the black list only when the newest header of that server verified it: a DKIM signature or SPF of the sender's own host or of its domain passed, and so did DMARC where the server checked it (without a DMARC result only the signature counts). A DMARC pass alone, which a service that sends for the domain or another host of it can give, lists nobody, nor does a signature of such a host. A header that names no server, as some servers write it, lists nobody, because anybody on the way can write one too. An AI verdict puts the sender's address on the black list, and the whole domain only once an AI verdict put another address of that domain there, and only when the domain itself signed the message, or its SPF passed where DMARC passed too: a verified subdomain such as news.example.com puts only the address on it, also when SPF passed for example.com without a DMARC result. The Log keeps only the domains of these checks, never the mailbox of an envelope sender. When the message carries no such header of your server, or the header shows that the sender was not verified, the message still goes to Spam, but nobody is put on the black list, so a forged message cannot block a real organization. The same holds for services that carry other people's messages, such as PayPal, Google or GitHub, booking sites, contact forms, marketplaces, help desks, signing services, work tools such as Notion, Figma, Trello, Asana or Jira, and communities such as Discord, Meetup or Substack, for mail whose Sender or Reply-To is at another domain or cannot be read, for mail with Sender headers that name different addresses, for mailing lists, and for a sender whose earlier mail passed, which Block Spam remembers also after you clear the log. A message from an unknown sender whose headers or structure Thunderbird cannot read, or not within 30 seconds, so that whether it is encrypted cannot be told, is not sent: it waits for the next check, and after the third try it stays where it is. One whose text alone Thunderbird does not give waits the same way, and after the third try it is sent without its text: the sender, Reply-To, To, the subject and the date. A message from a sender on your white list whose From your server explicitly failed (DMARC failed) is not trusted: it is left where it is, whatever you chose for mail without an AI verdict, and is never sent to an AI service. A message in a Sent folder that a receiving server delivered (it carries Delivered-To, X-Original-To, Authentication-Results, Received-SPF, an ARC header, the mark of a spam filter or Exchange's mark of mail from outside) puts its recipients on the white list only when your server verified that you sent it, so a message forged in your name, or a colleague's mail, filed into Sent teaches nothing. While Block Spam is still learning your server, such a message of yours waits: its recipients are not put on the white list yet, and their mail stays where it is and is not sent to an AI service (the Log says why and offers Block and Trust) until the server is learned and the message is checked again. Every sender its From names must be you or at your own domain, also where Thunderbird shows only the first one, and an automatic reply (such as an out-of-office answer) or a return receipt in a Sent folder teaches nothing either. An address that hides an invisible character, such as a zero-width space or one that turns text around, is looked up on your lists by the address it shows, also next to other senders in a From, and an AI verdict never lists it. The Log always says why.


## Uninstalling

Thunderbird deletes the add-on's data with it: the lists, the settings, the log and the keys. A ChatGPT plan sign-in ends at OpenAI only when Block Spam ends it, so remove the ChatGPT plan service first (or use Settings, Advanced, "Reset everything…"), then remove the add-on in Add-ons and Themes. Signing in on the tab keeps you logged in at OpenAI inside Thunderbird; "Open in my browser instead" does not. That login is Thunderbird's own and stays after the add-on is gone: to end it, remove the cookies of openai.com and chatgpt.com under Thunderbird Settings, Privacy & Security, Web Content.


## Build

Requires Node.js 20 or newer.

```bash
npm ci
```

```bash
npm run check
```

`npm run check` runs the type check, the unit tests and the build. The build writes:

- `dist/block-spam-<version>.xpi`, the add-on

The code is TypeScript bundled with esbuild, with one runtime dependency (`tldts`, for the Public Suffix List). Third-party licenses are listed in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

More documentation:

- [Design specification](docs/specs/2026-11-21-thunderbird-block-spam-design.md)
- [Implementation notes](docs/implementation-notes.md)
- [Manual test checklist](docs/manual-test-checklist.md)


## License

MIT, see [LICENSE](LICENSE).
