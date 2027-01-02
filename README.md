## Problem

I've been getting more and more spam, especially in the form of "cold emails", which basically means unwanted offers.
Companies are learning to use AI to help them send more spam like this.
This results in more and more spam coming in.
It will only keep getting worse.

I have the technical possibility to connect AI to scan my emails and get rid of spam for me, but I don't want to let AI into my email accounts. Not only that - formally I can't even do this in my company account, because I get confidential emails from customers.


## Solution

The following solution solves this problem completely without letting the AI read confidential emails, as long as you agree with the following statement:

*"If I've never written an email to this person or company, I don't accept that what they just sent me can be confidential."*

If yes, you are free to use AI.
If not, you may still benefit from this plugin without the AI, but it will only solve the problem partially.

![IDEA outgoing](IDEA-outgoing.png)

![IDEA](IDEA.png)

Both diagrams are in one Obsidian canvas: [IDEA.canvas](IDEA.canvas)


## Extra features

- a button to scan the entire `sent` folder to prefill the WHITE LIST in one go (without using AI)
    - this pretty much guarantees that AI will never read confidential emails from your customers
    - there is also an option to specify `start_date` and `end_date`, so that only a chosen portion of the `sent` folder is scanned
    - the correct `sent` folder is automatically chosen, but you can manually choose a different folder (e.g. if you have rules that split sent emails into different folders)
- manually add addresses and domains to the BLACK LIST or remove them from it - via GUI or with keyboard shortcuts:
    - `Alt` + `B` ⮕ add the address to the BLACK LIST (sadly the shortcut can't be just `B` - it would require Thunderbird's Experiment APIs, which give the plugin full access to your computer, and I can't accept that)
    - `Alt` + `Shift` + `B` ⮕ add the domain to the BLACK LIST
- manually add addresses and domains to the WHITE LIST or remove them from it - via GUI or with keyboard shortcuts (`Alt` + `W` for the address, `Alt` + `Shift` + `W` for the domain)
- WHITE LIST and BLACK LIST are shared by all email accounts by default, but you can change it to have separate white lists and black lists for each account, or to have both shared and individual ones
- use AI via API or your ChatGPT or Claude subscription (Claude subscription, due to Anthropic policy, requires a special way, which in this case is a separate small plugin that requires a full computer access permission in order to use Claude CLI directly on your computer)
- use AI decision models instead of LLMs
    - faster and cheaper
    - immune to prompt injection
- AI returns only a probability value that the email is spam, nothing else - the value is between 0.00 and 1.00 (always only 2 decimal digits)
- the user can modify the cutoff point - by default the cutoff is 0.85, meaning any probability above this value will classify the email as spam
- connect multiple AI services as fallback (when your limits run out on the main subscription, the next connected service can keep AI functioning)
- works together with my other two Thunderbird plugins, AI Translator and AI Responder, with nothing to set up: they wait until Block Spam has decided about a new email, and whoever you exclude from AI there is never sent to AI here either ([how they work together](docs/together.md))


## Extra features for non-AI usage

- create an extra folder on your email accounts and select it as the "screening folder" - this folder acts as something between `inbox` and `spam` - if the sender is not on the white list and not on the black list, and no AI is used, put the email into this folder
    - this is so that `spam` always means "useless junk", and e.g. `screener` means "maybe junk, maybe not"
    - shoutout to the team behind the **HEY** app - I took this cool idea from them


## Key settings

- if no AI service is present, or all of them failed (e.g. their limits ran out), and the sender is not on the white list and not on the black list, where to put the email?
    - default: leave it where it is (usually the `inbox`)
    - `spam`
    - the screening folder
- cutoff point - probability score above which the email will be classified as spam by AI
- prompt - you can modify the prompt that the AI receives regarding the email


## Privacy

- the plugin has no server of its own and collects no usage data - the WHITE LIST, BLACK LIST, settings and log stay in your Thunderbird profile - I made this plugin primarily for myself and I have no interest in your data - there is no business model here
- emails from senders on the WHITE LIST or the BLACK LIST never leave your computer, except for a few special cases:
    - you send them to AI yourself as a test
    - or your mail server says the email didn't really come from that sender (someone forged the address, or the sender's company set up DKIM, SPF or DMARC wrongly, which is very rare among legitimate businesses these days)
    - or your mail server couldn't tell where the email really came from (e.g. it was automatically redirected to you from another mailbox)
- only emails from unknown senders are sent, and only to the AI you connected yourself - it gets the sender, the `Reply-To` address, the recipients, the subject, the date and the first 20,000 characters of the text, never the attachments
- what the AI company does with them depends on its own terms
- emails that mention a company or person you excluded from AI in AI Translator or AI Responder are never sent, not even as a test
- without AI, or with an AI model running on your own computer (e.g. Ollama or LM Studio), no email leaves your computer
- API keys and sign-ins are stored unencrypted in your Thunderbird profile, and the plugin never asks for full access to Thunderbird or your computer


## Security and privacy audit

This is the security and privacy assessment that a fresh instance of Fable 5.2 effort Max wrote in ELI5 language and under 1000 characters:

> Block Spam is a careful mail sorter that lives in your Thunderbird.
>
> What it does well: it shows a letter to an outside AI helper only when it does not know the sender, and only after you agreed to it when you added the AI service. Letters from people you know, and locked (encrypted) letters, never leave your computer. Before a letter goes out, it blacks out secret codes, passwords and the secret parts of links. The AI may only give a score, nothing else. Backups hold no passwords, and the add-on asks for as few permissions as it can.
>
> Just fixed: fake replies could slip by unchecked, a trick address could pretend to be a friend, adding your own name as a second sender could skip the check, and a fake friend could get in even when the friend's mail server said "not me".
>
> What is left, on purpose: the AI company still reads letters from strangers, and your AI keys sit in Thunderbird without an extra lock, because Thunderbird has no safe for them.


The results of 11 rounds of AI improvements:

| Round | Claude Opus 5.5 (max) | Claude Fable 5.2 (xhigh) | GPT 6.2 Astra (xhigh) | Round score (lowest) |
|---|---|---|---|---|
| 1 | 91 / 88 | - | - | 91 / 88 |
| 2 | 90 / 90 | 87 / 90 | 58 / 65 | 58 / 65 |
| 3 | 89 / 93 | 84 / 94 | 65 / 60 | 65 / 60 |
| 4 | 92 / 94 | 94 / 92 | 64 / 70 | 64 / 70 |
| 5 | 95 / 96 | 91 / 97 | 72 / 71 | 72 / 71 |
| 6 | 91 / 98 | 97 / 94 | 74 / 71 | 74 / 71 |
| 7 | 94 / 97 | 99 / 96 | 62 / 79 | 62 / 79 |
| 8 | 99 / 99 | 97 / 96 | 68 / 70 | 68 / 70 |
| 9 | 94 / 98 | 98 / 98 | 82 / 73 | 82 / 73 |
| 10 | 100 / 94 | 97 / 96 | 70 / 78 | 70 / 78 |
| 11 | 94 / 98 | 97 / 100 | 70 / 68 | 70 / 68 |

*Each cell: security / privacy, out of 100. In round 1 only Opus 5.5 inspected.*


This is the comment of the main AI (Opus 5.5 effort Max) regarding the scores:

> Three robot inspectors checked Block Spam 11 times: Claude Opus 5.5 (effort max), Claude Fable 5.2 (effort xhigh) and GPT 6.2 Astra (effort xhigh). Each time they gave two marks out of 100, in two categories: security and privacy. Each time they started from a different side, like checking a house first from the doors, then the windows, then the roof.
>
> After every check, the problems they found were fixed, and the inspectors looked again with fresh eyes.
>
> Opus 5.5 and Fable 5.2 started near 90 and ended between 94 and 100. Fable 5.2 gave a perfect 100 for privacy at the end, and Opus 5.5 once gave 100 for security.
>
> GPT 6.2 Astra is the strictest. It takes off many points even for rare problems that need a lot of bad luck at once. Its marks went from about 60 to 70 or 82, depending on where it started.
>
> What it means: the big holes are closed. What is left are rare corner cases, and each round of fixes brings new code that the strict inspector checks again.


## Complete logic flow

The complete logic of the plugin in one interactive drawing: [logic-flow.html](https://mcaay.github.io/thunderbird-block-spam/docs/logic-flow.html)


## MIT License

If you want to copy this idea and implement it in other email clients - please go ahead - the world would be better without cold emails.
