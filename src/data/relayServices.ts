// Services that carry messages of other people under their own address: an invitation, a shared document, a
// payment request with a note, a notification of a message. A spam verdict on one such message says nothing about
// the service, so an AI verdict moves the message and never puts the service on the black list. Blocking by hand is
// unchanged. Registrable domains only; the list holds only certain cases. tests/core/decisionSafety.test.ts names the
// ones that must stay.

export const RELAY_SERVICES: readonly string[] = [
  // Payments, documents, collaboration.
  "amazon.com",
  "apple.com",
  "box.com",
  "dropbox.com",
  "dropboxmail.com",
  "ebay.com",
  "facebookmail.com",
  "github.com",
  "google.com",
  "googlegroups.com",
  "intuit.com",
  "linkedin.com",
  "microsoft.com",
  "paypal.com",
  "sharepointonline.com",
  "slack.com",
  "squareup.com",
  "stripe.com",
  "wetransfer.com",
  "zoom.us",
  // Work tools that tell of a comment, a task or a shared file of somebody else from an address of their own.
  "airtable.com",
  "asana.com",
  "atlassian.com",
  "atlassian.net",
  "basecamp.com",
  "bitbucket.org",
  "canva.com",
  "clickup.com",
  "figma.com",
  "gitlab.com",
  "loom.com",
  "miro.com",
  "monday.com",
  "notion.so",
  "smartsheet.com",
  "trello.com",
  "webex.com",
  "wrike.com",
  // Communities and publishing platforms that pass on posts and messages of their members.
  "discord.com",
  "instagram.com",
  "medium.com",
  "meetup.com",
  "nextdoor.com",
  "patreon.com",
  "quora.com",
  "redditmail.com",
  "substack.com",
  "twitter.com",
  "wordpress.com",
  "x.com",
  "youtube.com",
  // Booking and appointments.
  "airbnb.com",
  "booking.com",
  "calendly.com",
  "doodle.com",
  "eventbrite.com",
  "expedia.com",
  "opentable.com",
  // Contact forms and surveys.
  "formspree.io",
  "jotform.com",
  "surveymonkey.com",
  "typeform.com",
  "wix.com",
  // Marketplaces.
  "allegro.pl",
  "etsy.com",
  "fiverr.com",
  "olx.pl",
  "upwork.com",
  "vinted.com",
  // Help desks.
  "freshdesk.com",
  "helpscout.net",
  "intercom-mail.com",
  "zendesk.com",
  // Signing.
  "adobesign.com",
  "docusign.com",
  "docusign.net",
  "echosign.com",
  "hellosign.com",
  "pandadoc.com",
];

/** Services that carry messages of other people under every country domain of theirs: amazon.de, ebay.co.uk, paypal.fr. */
export const RELAY_BRANDS: readonly string[] = ["airbnb", "amazon", "booking", "ebay", "olx", "paypal", "vinted"];
