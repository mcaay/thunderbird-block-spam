// Services that carry messages of other people under their own address: an invitation, a shared document, a
// payment request with a note, a notification of a message. A spam verdict on one such message says nothing about
// the service, so an AI verdict moves the message and never puts the service on the black list. Blocking by hand is
// unchanged. Registrable domains only; the list is short on purpose and holds only certain cases.

export const RELAY_SERVICES: readonly string[] = [
  // Payments, documents, collaboration.
  "amazon.com",
  "apple.com",
  "box.com",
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
