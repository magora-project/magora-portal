// The signed-in user's access token, for a request that may need it: null when there is no session,
// or when reading it fails. `client` is the Supabase client, passed in so Node can test this.
export async function accessToken(client) {
  try {
    const { data } = await client.auth.getSession()
    return data?.session?.access_token ?? null
  } catch {
    return null
  }
}
