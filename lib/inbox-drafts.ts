export type InboxDrafts = Record<string, { text: string; error: string | null }>;

export function inboxDraftKey(accountId: string, threadId: string) {
  return JSON.stringify([accountId, threadId]);
}

export function restoreFailedDraft(
  drafts: InboxDrafts,
  originalKey: string,
  sent: string,
  error: string,
): InboxDrafts {
  return { ...drafts, [originalKey]: { text: drafts[originalKey]?.text || sent, error } };
}
