// The optional data collection the manifest declares: what can be sent to the AI
// providers the user adds. Where Thunderbird has data collection permissions, the user
// grants it with the first AI host and can withdraw it in the Add-ons Manager.

/**
 * Declared as optional data collection in the manifest and granted together with the first AI host: the mail itself
 * and the addresses in it. Once they were seen granted, a request needs both, so withdrawing either stops sending.
 */
export const DATA_COLLECTION: readonly string[] = ["personalCommunications", "personallyIdentifyingInfo"];
