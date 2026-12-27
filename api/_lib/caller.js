// The signed-in caller behind a request, from its bearer token.
export async function verifyCaller(url, anonKey, req, signInMessage) {
  const jwt = req.headers?.authorization?.replace(/^Bearer\s+/i, '')
  if (!jwt) return { error: signInMessage, status: 401 }

  // Validate the session against GoTrue rather than decoding locally — GoTrue understands this
  // project's kid'd JWT-signing-key tokens (the same reason storage-upload validates this way).
  try {
    const r = await fetch(`${url}/auth/v1/user`, {
      headers: { apikey: anonKey, Authorization: `Bearer ${jwt}` },
    })
    if (!r.ok) return { error: 'Invalid or expired session', status: 401 }

    const user = await r.json()
    if (!user?.id) return { error: 'Invalid or expired session', status: 401 }
    return { userId: user.id }
  } catch (e) {
    // No answer, or one that cannot be read: the token was neither accepted nor rejected. Only the
    // error's name is logged, because its message can quote the token.
    console.error('session check failed:', e?.name)
    return { error: 'Could not check your session, try again', status: 503 }
  }
}
