/** Returns a link from catalog or jar metadata only when it is an http or https URL. */
export function safeExternalUrl(url?: string | null): string | undefined {
  if (url && /^https?:\/\//i.test(url)) return url;
}
