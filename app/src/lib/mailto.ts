/**
 * A `mailto:` link for an order. Orders go out from the owner's own mail
 * app, never from Teremu: this only prefills the message. Browsers and mail
 * clients cut very long links, so past `MAX_LENGTH` the body is left out
 * (the sheet's "copy order" is the way to paste it). '' when there is no
 * address. Pure, so it is unit-tested.
 */
const MAX_LENGTH = 1900

export function mailtoLink(email: string, subject: string, body: string): string {
  const to = email.trim()
  if (!to) return ''
  const head = `mailto:${to}?subject=${encodeURIComponent(subject)}`
  // Mail clients want CRLF line breaks in a mailto body.
  const full = `${head}&body=${encodeURIComponent(body.replace(/\r?\n/g, '\r\n'))}`
  return full.length <= MAX_LENGTH ? full : head
}
