// Services that carry messages of other people under their own address: an invitation, a shared document, a
// payment request with a note, a notification of a message. A spam verdict on one such message says nothing about
// the service, so an AI verdict moves the message and never puts the service on the black list. Blocking by hand is
// unchanged. Registrable domains only; the list is short on purpose and holds only certain cases.

export const RELAY_SERVICES: readonly string[] = [
  "amazon.com",
  "apple.com",
  "box.com",
  "docusign.net",
  "dropbox.com",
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
];

/** Services that carry messages of other people under every country domain of theirs: amazon.de, ebay.co.uk, paypal.fr. */
export const RELAY_BRANDS: readonly string[] = ["amazon", "ebay", "paypal"];
