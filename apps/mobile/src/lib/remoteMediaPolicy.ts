/**
 * Build-time switch, set by the self build: site favicons and embedded Markdown media are not
 * fetched from remote hosts.
 */
export const REMOTE_MEDIA_BLOCKED = process.env.EXPO_PUBLIC_T3_BLOCK_REMOTE_MEDIA === "1";
