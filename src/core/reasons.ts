// The reason codes written to the log, in one module that the pages can load as well. The settings page translates
// them.

export const REASONS = {
  whiteAddress: "white-address",
  whiteDomain: "white-domain",
  blackAddress: "black-address",
  blackDomain: "black-domain",
  aiAbove: "ai-above",
  /** Scored as spam, but the receiving server could not verify the sender: nothing is put on the black list. */
  aiUnverified: "ai-unverified",
  /** Scored as spam, but the headers could not be read: nothing is put on the black list. */
  aiUnread: "ai-unread",
  /** Scored as spam without the text, which Thunderbird did not give three times: nothing is put on the black list. */
  aiTextUnread: "ai-text-unread",
  /** Scored as spam on its headers alone, because its Content-Type headers name different types: nothing is put on the black list. */
  aiTypeUntold: "ai-type-untold",
  /** Scored as spam on its headers alone, because the message is larger than 5 MB: nothing is put on the black list. */
  aiTooLarge: "ai-too-large",
  /** Scored as spam, but no header of the account's server verifies senders: nothing is put on the black list. */
  aiNoHeader: "ai-no-header",
  /** Scored as spam, but the verification does not come from the account's server: nothing is put on the black list. */
  aiForeign: "ai-foreign",
  /**
   * Written by versions that learned the server of each account from mail of the white list (until 2026-12-01): scored
   * as spam while that server was not known yet. No decision gives it any more; the Log still reads its old rows.
   */
  aiServerLearning: "ai-server-learning",
  /** Scored as spam, but the account's server writes headers that name no server, which prove nothing: nothing is listed. */
  aiUnnamed: "ai-unnamed",
  /** Not above the cutoff, and the user trusts senders whose mail passed: the verified address went on the white list. */
  aiBelowTrusted: "ai-below-trusted",
  /** Scored as spam, but earlier mail of the sender passed: only the message is moved. */
  aiPassedBefore: "ai-passed-before",
  /** Scored as spam, but the sender carries messages of other people: only the message is moved. */
  aiRelay: "ai-relay",
  /** Scored as spam, but the original sender of a forwarded message cannot be verified: only the message is moved. */
  aiForward: "ai-forward",
  aiBelow: "ai-below",
  noAi: "no-ai",
  /** The user keeps the mail of this account away from AI services. */
  aiOffAccount: "ai-off-account",
  aiFailed: "ai-failed",
  /** AI Translator or AI Responder excludes an address in the message from AI: nothing went to a service. */
  excluded: "excluded",
  /** The same, with one of them that is not installed here: excluded on another computer with the same mailbox. */
  excludedElsewhere: "excluded-elsewhere",
  /** One of them is installed and did not say, at several checks, whether an address in the message is excluded. */
  exclusionUnknown: "exclusion-unknown",
  /** One of them is not installed here, and what was excluded with it on another computer could not be read. */
  exclusionUnread: "exclusion-unread",
  /** An answer was cut off at the output cap, or was far too long to be a score: no other service got the message. */
  aiCutOff: "ai-cut-off",
  /** Automatic scoring is paused: the most messages an hour were sent already. */
  aiLimit: "ai-limit",
  /** Automatic scoring is paused: the most messages in 24 hours were sent already. */
  aiLimitDay: "ai-limit-day",
  /**
   * The receiving server failed the From of a sender on the white list, and no AI service gave a verdict (none set
   * up, the account kept away from them, a limit, a failure): the message is not trusted and stays where it is.
   */
  senderFailed: "sender-failed",
  /**
   * A check of the sender in the message says that the From of a sender on the white list failed, but the check is not
   * the receiving server's own word: a header below the server's own, or a newest header of another server (a
   * filtering service in front of the mailbox server), which says so or cannot be read as it was written. So is the
   * server's verdict on an ARC chain that stands alone above more headers in its name (a server that writes one header
   * per check). The message is not trusted, not sent anywhere and stays where it is.
   */
  senderFailedUnsure: "sender-failed-unsure",
  /** The receiving server failed the From of a sender on the white list, and the AI service did not call it spam: it stays. */
  senderFailedPassed: "sender-failed-passed",
  /** The receiving server failed the From of a sender on the white list, and the AI service called it spam: only the message is moved. */
  senderFailedSpam: "sender-failed-spam",
  /**
   * The sender is on the white list, but what the receiving server found about the sender cannot be read: it took the
   * message in twice (a redirect from another mailbox) and its first pass is not there to read (owner decision of
   * 2026-12-02), or its own newest header cannot be read as it wrote it (since 2026-12-03). Decided as a From the
   * server failed. Without a verdict the message stays where it is. The detail is the server's verdict on the chain,
   * and empty for a header that cannot be read: nothing that was read in such a header is told.
   */
  senderUnchecked: "sender-unchecked",
  /** Such a message, and an AI service let it pass: it stays where it is, and the pass trusts nobody. */
  senderUncheckedPassed: "sender-unchecked-passed",
  /** Such a message, and an AI service calls it spam: it goes to Spam, and nobody is listed. */
  senderUncheckedSpam: "sender-unchecked-spam",
  /**
   * The From holds no plain address, and the address found in it is on the white list: what a From shows is not who
   * sent the message, so it is not trusted, and it is not sent or moved either, because it may be that sender's.
   */
  senderRecovered: "sender-recovered",
  /** Encrypted mail is never sent to an AI service. */
  encrypted: "encrypted",
  /** Whether the message is encrypted, or who sent it, could not be told three times: it is left where it is and never sent. */
  unreadable: "unreadable",
  /** The headers of a message whose Date lies before protection could not be read until the last try: when it arrived is not known, and it is left where it is. */
  arrivalUnread: "arrival-unread",
  /**
   * The source that names the original sender of a wrapped forward gives several authors, one of them on a list: the
   * message is not sent, stays where it is, and nobody is listed. Also the rows of a From of several authors that
   * versions before the owner's decision of 2026-12-02 logged.
   */
  severalAuthors: "several-authors",
  /**
   * The From of the message itself names several authors (owner decision of 2026-12-02): it goes to Spam without an AI
   * service, and nobody is listed.
   */
  severalAuthorsSpam: "several-authors-spam",
  /** The original sender of a wrapped forward cannot be found, and the user keeps such mail from AI services. */
  forwardUnresolved: "forward-unresolved",
  /** A reply to a message of the user's own from a sender on neither list, and the user keeps such replies from AI services. */
  replyToOwn: "reply-to-own",
  /** Whether the message answers one of the user's own could not be checked three times, and the user keeps such replies from AI services. */
  replyUnchecked: "reply-unchecked",
  /** None of the messages a reply names was found, and the user keeps such replies from AI services. */
  replyNotFound: "reply-not-found",
  /** A reply to a message of a sender on the white list, from a sender on neither list, and the user keeps replies from AI services. */
  replyInTrustedThread: "reply-in-trusted-thread",
  /** The sender may be a recipient of a copy in a Sent folder that waits for the server of its account (see PendingSentCopies). */
  sentCopyPending: "sent-copy-pending",
  senderUnparsed: "sender-unparsed",
  noJunkFolder: "no-junk-folder",
  noScreeningFolder: "no-screening-folder",
  moveFailed: "move-failed",
  whitelisted: "whitelisted",
  /** A reply was moved away before the message it answers was found, and that turned up: the reply is back in the Inbox. */
  replyFound: "reply-found",
  /** The message could not be handled: the detail says why. */
  failed: "failed",
} as const;

/**
 * The reason of an entry that only records where the mail of a message went: its decision was not made, because
 * something changed while it was being scored (protection paused, the account or a service switched off). It
 * decides nothing, and the message is not recorded as processed.
 */
export const REASON_UNDECIDED = "undecided";
/**
 * The reason of an entry about requests that went out, or were about to, when the background stopped before their
 * message was logged: their delivery is not confirmed. It names the services and the time, and nothing of the message.
 */
export const REASON_UNCONFIRMED = "unconfirmed";
/**
 * The reason of an entry about a sent message whose recipients Thunderbird could not read at three watches in a row:
 * nobody was learned from it, and the mail of its account no longer waits for it.
 */
export const REASON_SENT_UNREADABLE = "sent-unreadable";
/**
 * The detail of an entry with the reason REASONS.unreadable when Thunderbird did not give the message in time at its
 * last try. Any other detail of such an entry is what Thunderbird said when the read failed.
 */
export const UNREADABLE_TIMEOUT = "timeout";
