// Who the "claim a handle" prompt is open for: a user id, or null. A request or a dismissal can
// arrive after the account has changed, so each names the user it came from. No React import, so
// node:test can run this.

// The new holder when `userId` asks for the prompt: unchanged if they are no longer the current user.
export function requestPrompt(promptFor, userId, currentUserId) {
  return userId === currentUserId ? userId : promptFor
}

// The new holder when the prompt shown to `userId` is dismissed: unchanged if it is now another user's.
export function dismissPrompt(promptFor, userId) {
  return promptFor === userId ? null : promptFor
}

// Whether to show the prompt to `userId`. listenerState is { owner, value } from listenerLoad.js. Its
// owner must match, because a missing profile can also mean this user's has not been read yet.
export function showsPrompt(promptFor, userId, listenerState) {
  return promptFor === userId && listenerState?.owner === userId && !listenerState.value?.handle
}
