// The optional data collection the manifest declares: what can be sent to the AI
// providers the user adds. Where Thunderbird has data collection permissions, the user
// grants it with the first AI host and can withdraw it in the Add-ons Manager.

/** Declared as optional data collection in the manifest. Granted together with the first AI host. */
export const DATA_COLLECTION: readonly string[] = ["personalCommunications", "personallyIdentifyingInfo"];
/** The mail itself: once the user has withdrawn it, nothing is sent to an AI service. */
export const PERSONAL_COMMUNICATIONS = "personalCommunications";
