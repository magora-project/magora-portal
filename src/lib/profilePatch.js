// The update a profile save sends. updateListener changes only the columns it is
// given, so avatar_path is left out unless a new picture was uploaded: the stored
// avatar then stays as it is, whatever this page last read.
export function profilePatch({ displayName, bio, homeRegion }, uploadedAvatarPath) {
  const patch = {
    display_name: displayName || null,
    bio: bio || null,
    home_region: homeRegion || null,
  }
  if (uploadedAvatarPath) patch.avatar_path = uploadedAvatarPath
  return patch
}
