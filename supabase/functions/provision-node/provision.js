// @ts-check
// The registration steps of provision-node, kept apart from index.ts so that Node can test them.
// No imports: Deno and Node both load this file as it is.
// Spec: docs/superpowers/specs/2026-12-27-node-registration-guardrails-design.md §3.6

/**
 * The parts of the service-role Supabase client used here.
 * @typedef {object} Admin
 * @property {(fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown, error: unknown, status?: number }>} rpc
 * @property {{ admin: AuthAdmin }} auth
 */
/**
 * @typedef {object} AuthAdmin
 * @property {(attributes: { email: string, password: string, email_confirm: boolean }) => PromiseLike<{ data: { user: { id: string } | null }, error: unknown }>} createUser
 * @property {(id: string) => PromiseLike<{ error: unknown }>} deleteUser
 */
/**
 * @typedef {object} Fields
 * @property {string} name
 * @property {string} hardware_type
 * @property {number} lat
 * @property {number} lon
 * @property {number | null} [elevation_m]
 * @property {string | null} [elevation_unit]
 * @property {string} habitat_type
 * @property {string[] | null} [species_whitelist]
 * @property {string} owner_id
 */
/** @typedef {{ status: number, body: Record<string, unknown> }} Answer */
/** @typedef {{ message: string, code?: string }} Cause What may be logged about a failure. */
/** @typedef {{ refusal: Answer | null, cause: null } | { refusal: null, cause: Cause }} Verdict */

const CANT_REGISTER = "This account can't register nodes. Get in touch with Magora."

/** @type {Record<string, { status: number, error: string }>} */
const REFUSALS = {
  node_identity: { status: 403, error: CANT_REGISTER },
  account_hidden_node: { status: 403, error: CANT_REGISTER },
  account_limit: {
    status: 429,
    error: "Registration limit reached (5 nodes in 7 days). Get in touch if you're building more.",
  },
  daily_limit: {
    status: 429,
    error: 'Magora has reached its limit for new nodes today. Please try again tomorrow.',
  },
}

// How long to wait for one call. A call that never answers would otherwise hold the function until the
// platform kills it, with no cleanup and no log. Longer than the database's 8 second statement timeout,
// so a slow statement normally reports its own failure first.
export const CALL_TIMEOUT_MS = 10_000

/**
 * The call's answer, or a rejection once it has taken too long. The call itself is not stopped: it may
 * still finish later, which the cleanup order allows for.
 * @template T
 * @param {PromiseLike<T>} call
 * @param {number} ms
 * @returns {Promise<T>}
 */
function within(call, ms) {
  /** @type {ReturnType<typeof setTimeout>} */
  let timer
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer after ${ms} ms`)), ms)
  })
  return Promise.race([call, /** @type {Promise<never>} */ (late)]).finally(() => clearTimeout(timer))
}

/** @returns {Answer} */
const failed = () => ({ status: 500, body: { error: 'Provisioning failed' } })

/**
 * The message and code of an error, without the node's credentials. Never log the error itself: its
 * other properties can repeat the request.
 * @param {unknown} error
 * @param {string[]} secrets
 * @returns {Cause}
 */
function describe(error, secrets) {
  /** @param {string} text */
  const clean = (text) => secrets.reduce((t, secret) => t.replaceAll(secret, '[removed]'), text)
  const { message, code } = /** @type {{ message?: unknown, code?: unknown }} */ (Object(error))
  /** @type {Cause} */
  const cause = { message: typeof message === 'string' ? clean(message) : 'unknown error' }
  if (typeof code === 'string') cause.code = clean(code)
  return cause
}

/**
 * Calls one of the two functions that answer null or a refusal code. Anything else is a failure.
 * @param {Admin} admin
 * @param {string} fn
 * @param {Record<string, unknown>} args
 * @param {string[]} secrets
 * @param {number} timeoutMs
 * @returns {Promise<Verdict>}
 */
async function ask(admin, fn, args, secrets, timeoutMs) {
  try {
    const { data, error, status } = await within(admin.rpc(fn, args), timeoutMs)
    if (error) return { refusal: null, cause: describe(error, secrets) }
    // supabase-js turns a 404 with an empty body into this, with data and error both null. These
    // functions return text, so a real answer is never a 204.
    if (status === 204) return { refusal: null, cause: { message: 'empty answer' } }
    if (data === null) return { refusal: null, cause: null }
    if (typeof data === 'string' && Object.hasOwn(REFUSALS, data)) {
      const { status: refusalStatus, error: message } = REFUSALS[data]
      return { refusal: { status: refusalStatus, body: { error: message, code: data } }, cause: null }
    }
    return { refusal: null, cause: describe({ message: `unknown answer: ${JSON.stringify(data)}` }, secrets) }
  } catch (error) {
    return { refusal: null, cause: describe(error, secrets) }
  }
}

/**
 * Registers a node and answers with its credentials, a refusal, or a 500. The credentials never reach
 * `log` or an error body.
 * @param {{ admin: Admin, fields: Fields, log: (message: string, detail: Record<string, unknown>) => void, timeoutMs?: number }} options
 * @returns {Promise<Answer>}
 */
export async function provisionNode({ admin, fields, log, timeoutMs = CALL_TIMEOUT_MS }) {
  // Before the auth user exists, so that a refused request normally creates nothing.
  const first = await ask(admin, 'node_registration_refusal', { p_owner_id: fields.owner_id }, [], timeoutMs)
  if (first.cause) {
    log('provision-node: the registration check failed', first.cause)
    return failed()
  }
  if (first.refusal) return first.refusal

  // The email is synthetic: a node needs no real inbox.
  const email = `node-${crypto.randomUUID()}@magora.internal`
  const password = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '')
  const secrets = [email, password]

  /** @type {string} */
  let nodeId
  try {
    const { data, error } = await within(admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true, // skip email verification flow
    }), timeoutMs)
    if (error) throw error
    if (!data?.user?.id) throw new Error('no user in the answer')
    nodeId = data.user.id
  } catch (error) {
    // If only the answer was lost, an auth user stays behind that owns nothing and whose password nobody
    // has. Its id is unknown here; scripts/cleanup-orphan-node-users.sql finds such users.
    log('provision-node: creating the auth user failed', describe(error, secrets))
    return failed()
  }

  /**
   * One cleanup step. A failure is logged with the node id, for an operator to finish by hand.
   * @param {string} step
   * @param {() => PromiseLike<{ error: unknown }>} call
   */
  const cleanUp = async (step, call) => {
    try {
      const { error } = await within(call(), timeoutMs)
      if (error) throw error
    } catch (error) {
      log(`provision-node: cleanup failed: ${step}; check auth.users and nodes for this id`, { node_id: nodeId, ...describe(error, secrets) })
    }
  }
  const deleteUser = () => cleanUp('delete the auth user', () => admin.auth.admin.deleteUser(nodeId))

  const whitelist = fields.species_whitelist
  // Every parameter, with null for an empty one: JSON drops undefined, and PostgREST would then find no
  // function with these parameters.
  const registered = await ask(admin, 'register_node', {
    p_node_id: nodeId, // the node's id is its auth user's id
    p_owner_id: fields.owner_id,
    p_name: fields.name,
    p_hardware_type: fields.hardware_type,
    p_lat: fields.lat,
    p_lon: fields.lon,
    p_elevation_m: fields.elevation_m ?? null,
    // Elevation is stored as entered; the unit records ft or m (ft by default, the fleet convention).
    p_elevation_unit: fields.elevation_unit === 'm' ? 'm' : 'ft',
    p_habitat_type: fields.habitat_type,
    p_species_whitelist: whitelist && whitelist.length > 0 ? whitelist : null,
  }, secrets, timeoutMs)

  if (registered.cause) {
    log('provision-node: registering the node failed', { node_id: nodeId, ...registered.cause })
    // The row may have been saved and only the answer lost. The auth user goes first: a register_node
    // that finished is then undone by the cancel, and one that runs late finds no auth user and fails.
    await deleteUser()
    await cleanUp('cancel the registration', () => admin.rpc('cancel_node_registration', { p_node_id: nodeId }))
    return failed()
  }
  if (registered.refusal) {
    await deleteUser()
    return registered.refusal
  }

  return { status: 200, body: { node_id: nodeId, email, password } }
}
