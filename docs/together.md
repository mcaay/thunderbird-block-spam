# Working together

Block Spam, AI Translator and AI Responder are three separate Thunderbird add-ons by the same owner. Each works alone, and any two or all three work together, whatever is installed, removed, switched off or updated first. Nothing has to be set up for that. This file is the same in all three repositories.

| Add-on | ID | Lock |
|---|---|---|
| Block Spam | `block-spam@thunderbird-block-spam` | `lock1.0` |
| AI Translator | `ai-translator@mcaay.github.io` | `lock2.0` |
| AI Responder | `ai-responder@thunderbird-ai-responder` | `lock3.0` |

## Who may go to an AI

1. **Excluded** ("Wyklucz"): a company or person whose mail never goes to an AI, in none of the three add-ons, whoever asks, also not by hand. No other list and no setting sends it to an AI after all. A company is excluded with its whole domain and all subdomains, a person at a public provider (gmail.com, wp.pl) with the address. A mail counts as soon as an excluded address stands anywhere in it: sender, recipients, forwarded or quoted text, also as the target of a link, and also in a part that is too long to be sent. An attached message counts with its headers and its text. Other attached files count for an add-on that gives them to its AI. A file that cannot be read is not given to the AI, and then it does not stop the mail. When the text cannot be read, nobody can tell, so the mail does not go, unless nobody at all is excluded. An exclusion changes nothing else: the mail stays where it is, also where Block Spam moves mail without an AI verdict. What Block Spam decides without an AI keeps its priority: mail of a sender on its black list, and mail whose From names several authors, still goes to Spam. Only a person takes an exclusion back.
2. **Known company**: somebody of its own domain has been written to. Its mail does not go to an AI by itself. A person can have one mail handled, or put the company on the list "always" of that add-on. The list "always" is separate in AI Translator and in AI Responder. AI Translator goes on by itself in a conversation whose first mail was translated, so that a new client does not suddenly get mail in a foreign language after our first answer. A setting "for everyone" switches this rule off, for companies that have consent or use self-hosted AI (e.g. Qwen, GLM 5.3, DeepSeek).
3. **Everybody else**: strangers, and known people at public providers. AI Translator and AI Responder handle their mail by themselves. Block Spam has only strangers scored.

Known means: on the white list of Block Spam, when that is installed and its list is complete. Otherwise the add-on's own list decides, made once from the recipients in Sent (addresses only, no AI) and extended by every mail that is sent. An IMAP folder Sent without any mail counts as not read yet, so that list is not ready. A company's own domain is known as a whole, as in Block Spam. The own list is kept up to date also while Block Spam is there, so that nothing changes for the worse when it goes. Old mail is never searched for a single message.

When something cannot be found out (an add-on is installed but does not answer in time, a list is not ready yet), the mail does not go to an AI by itself. A missing add-on is no such case: the call then fails at once.

## Messages between the add-ons

Sent with `browser.runtime.sendMessage(ID, message)` and answered in `runtime.onMessageExternal`, only to the three IDs above (`sender.id`). Each answers from its own data, so nothing can go round in circles. Only `willTranslate` may ask Block Spam `isWhitelisted`, because Block Spam asks nobody for that answer. Unknown messages get no answer. New fields may be added; whoever does not know one ignores it. `accountId` is Thunderbird's id of the account. Whoever asks waits at most 3 seconds.

| Message | Answered by | Answer |
|---|---|---|
| `{ type: "hello" }` | all | `{ name, version, lock }`. Every add-on says it to the two others when it starts, so each knows who is there. |
| `{ type: "isWhitelisted", address, accountId }` | Block Spam | `{ whitelisted, complete }`. By address or domain, in the lists that hold for this account. `complete`: Sent was scanned without a start date and learning from sent mail is on, so "not on the list" means "unknown". |
| `{ type: "isExcluded", addresses, accountId }` | AI Translator, AI Responder | `{ excluded, entry, none }`: whether one of the addresses is excluded, and by which entry. `none: true` when nobody at all is excluded there for this account: then nothing has to be searched, and a mail that cannot be read is no obstacle. (`address` alone is understood as well, and so is an empty list. Without `accountId` the answer holds for all mailboxes together.) |
| `{ type: "willTranslate", accountId, headerMessageId, address }` | AI Translator | `{ translates }`: whether a reply to this mail that is written in the employee's language will be translated when it is sent. AI Responder writes in the client's language when the answer is not `true`. |

## Exclusions made on another computer

A mailbox may be open on several computers that do not have the same add-ons. So AI Translator and AI Responder keep one record with all their exclusions in their own IMAP folder ("AI Translator", "AI Responder") at the top of the account or right below its inbox, and each of the three reads the record of an add-on that is not installed on its own computer. The record is one mail:

- Subject `exclusions`. The body is text in base64, and its last line is `{"type":"exclusions","at":<time in ms>,"entries":["firma.pl","jan@gmail.com"]}`: everything that is excluded now. Nothing has to be added up. The highest UID counts. Whoever writes a new one deletes the older ones.
- Write a new exclusion again after about 1 minute and after about 10 minutes, as long as nobody has changed it meanwhile, and only then delete the older mail. Thunderbird now and then skips a new message in a folder until the folder is opened anew: when it hears of the deletion of a later message first, it asks the server only for messages after that one. The repeat has a higher UID, so it arrives. Taking an exclusion back does not have to be repeated: whoever misses that only sends less.
- Genuine is only a mail without `Received`, `Return-Path` and `Delivered-To`, because every mail that was delivered from outside has one of them, and with the author and Message-ID of the add-on: From `AI Responder <ai-responder@localhost>` and an ID that ends with `@ai-responder>`, or From `AI Translator:;` and an ID that ends with `@ai-translator>`. Everything else is ignored.
- The entries count like an answer `excluded: true` of that add-on. Only the add-on that made an exclusion takes it back.
- A folder without such a record: nobody is excluded there, or an older version wrote it. Whoever has read a record before and finds none, or cannot reach the folder, keeps what it knew. A missing folder holds nothing up. A folder that is made while Thunderbird runs is known there only after its next start. A folder that looks empty may not be loaded yet: whoever has never read a record there waits for up to 5 minutes before it counts as empty, unless it has asked the server for the folder itself.

## The numbered locks

An open convention, so that add-ons that handle new mail take turns: nobody should translate, answer and pay for what a spam filter is about to move. Any other add-on may join with a number of its own: `lock1.5` comes between the first two.

1. As soon as you hear of a new message (`messages.onNewMailReceived`), put a tag on it whose key and name are your lock. Make the tag first with `messages.tags.create`, otherwise Thunderbird ignores it.
2. Wait one second, so that the others can do the same. A lock from another computer takes longer, often 2 to 3 seconds: whoever has seen a lower lock in this mailbox within the last 30 days that no add-on on this computer has put on waits 5 seconds instead. Then wait until the message has no tag `lock<number>` with a lower number than yours.
3. If the message has left its folder or is junk by then, leave it alone.
4. When you are done, take your tag off, also from the copy when it was moved. If you put the message off and expect to decide it within the next minutes, leave the tag on until then, but never longer than 5 minutes after you put it on. If it takes longer, take it off at once. First take it off the message and make sure that this holds, and only then delete the tag with `messages.tags.delete`, when no message has it any more. A slow server may carry out the first step only after the second and bring the tag back, so look again for some minutes (for example after 5 seconds, 30 seconds and 3 minutes), take it off again when it is back, and keep the tag on the list for that long. So the user's list of tags stays clean, and the header of an open mail does not keep showing it. When you start, take off what you left behind, on the messages as well.
5. In the junk folder nobody waits for a lock.
6. A lock that is still there after 5 minutes may have been left behind. Do not treat the message as checked: do nothing with it by yourself, until the lock is gone or a person opens the message.

Good to know: `messages.update` replaces the whole list of tags, so two add-ons can wipe each other's. Read the tags right before you write them, and again after about 100 ms, until your change holds. Never touch other tags. Do not wait for `messages.update` without a limit: it may never answer when the message is moved at the same time. On IMAP the tag is stored on the server, so it reaches all computers of a shared mailbox, and the first one to take it off takes it off for all. But Thunderbird tells an add-on only of tags that are on its own list of tags. Whoever waits therefore puts `lock1.0` on that list while its mails wait, when Block Spam does not answer `hello` on this computer, or reads the keywords of the message itself.

Known limit: a lock from another computer can come too late or not at all. The first time, nobody on this computer knows yet that there is another one. And now and then Thunderbird does not read a change of the tags from the server until it sends its next command (seen in 5 of 90 tries with a test server). A message that is spam may then go to the AI of an add-on on the other computer. Exclusions and the list of known companies do not depend on locks. Whoever wants to be sure installs Block Spam on every computer that has one of the two others. Do not try to wake Thunderbird up by writing the read flag of a new message with its present value: that can make a message unread again that somebody has just read on another computer.

An add-on may leave out its lock when none of the three with a higher number is installed. Block Spam puts its lock on by itself when one of the two others is installed (`hello`), and otherwise only when the user asks for it in its settings: for add-ons of other people, and for AI Translator or AI Responder on another computer with the same mailbox.
