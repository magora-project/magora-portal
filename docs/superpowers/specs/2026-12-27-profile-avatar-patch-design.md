# A profile save leaves the avatar alone unless a new one was uploaded

- **Date:** 2026-12-27
- **Status:** design approved by David 2026-12-27 (option 1 below)
- **Issue:** #160
- **Lane:** Specced. Depth: `standard`. No migration, no `api/` change, no control file.

## 1. Problem

`handleSubmit` in `src/components/ProfileEditorModal.jsx` always writes `avatar_path`. With no new picture
chosen it takes the value from the live context: `listener?.avatar_path ?? null`. Confirmed by reading the
code, not reproduced at runtime:

- **Failed refresh.** Each auth event for the same user, such as a token refresh, reads the profile again,
  and `getListenerByUser` returns null when that read fails. The editor stays open, and a save then writes
  `avatar_path: null`, which removes the user's avatar from their profile.
- **Old path.** If another tab or device has changed the avatar path since this page last read the profile,
  a save writes the old path back.

The display name, region and bio come from form state, copied when the editor opened, so a failed refresh
does not blank them.

## 2. Requirements

- **R-1** A save with no new picture chosen sends no `avatar_path` field, whatever `listener` holds.
- **R-2** A save with a new picture sends the path the upload returned.
- **R-3** `display_name`, `bio` and `home_region` are sent on every save, with an empty value sent as null,
  as today.

## 3. Options

1. **Send `avatar_path` only after an upload (chosen).** `updateListener` passes its patch straight to the
   Supabase update, which changes only the columns it is given. Fixes both cases.
2. Copy the path when the editor opens. Fixes the failed refresh, not the old path.
3. Keep the last good profile when a read fails. Changes the auth state for every reader, and does not fix
   the old path.

## 4. Design

- New `src/lib/profilePatch.js`, with no imports, so `node:test` can run it. It exports
  `profilePatch({ displayName, bio, homeRegion }, uploadedAvatarPath)`, which returns
  `{ display_name, bio, home_region }`, each `value || null`, and adds `avatar_path` only when
  `uploadedAvatarPath` is truthy.
- `handleSubmit` uploads the picture if one was chosen, and passes the returned path, or null, to
  `profilePatch`. It gives the result to `updateListener` and no longer reads `listener`.

The session check, the upload, the refresh after the save, the error handling and the follow-visibility
switch do not change. The editor has no control for removing an avatar, so no user loses a way to do so.

## 5. Testing

`node:test` covers `profilePatch`:

- with no uploaded path, the result has no `avatar_path` key (checked by key, not by value);
- with an uploaded path, `avatar_path` is that path;
- empty text fields become null, and filled ones are passed through.

The repo has no React renderer and this adds none, so the call in `ProfileEditorModal.jsx` is not covered by
these tests. Review reads it.

## 6. Out of scope

- After a failed read, the navbar shows an initial instead of the avatar and hides "Edit profile" until the
  next successful read. The stored profile is not affected.
- Text fields: a save still overwrites name, region and bio changed elsewhere since the editor opened.
- A "remove avatar" control.
- `JournalPage`'s claim form, which inserts a new row, so there is no earlier avatar to lose.

## 7. Delivery

One PR, `standard`, `specced`, that closes #160.
