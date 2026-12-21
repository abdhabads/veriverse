"use client";

import { Analytics, type BeforeSendEvent } from "@vercel/analytics/next";

// Query strings and hashes can carry password-reset tokens, search terms or
// shared text, so they are removed before anything is sent.
export function stripUrlDetails(event: BeforeSendEvent): BeforeSendEvent {
  return { ...event, url: event.url.split(/[?#]/)[0] };
}

export default function SiteAnalytics() {
  return <Analytics beforeSend={stripUrlDetails} />;
}
