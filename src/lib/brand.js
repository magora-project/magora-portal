// Brand switch (portal v4 plan, Task 11). Opt-in ?brand=v4; an explicit choice persists in a cookie.
export const BRANDS = ['current', 'v4']
export const COOKIE = 'magora_brand'

export function explicitBrand(search) {
  const v = new URLSearchParams(search || '').get('brand')
  return BRANDS.includes(v) ? v : null
}

function cookieBrand(cookie) {
  for (const part of String(cookie || '').split(';')) {
    const piece = part.trim()
    const eq = piece.indexOf('=')
    if (eq === -1 || piece.slice(0, eq) !== COOKIE) continue
    const v = piece.slice(eq + 1)
    if (BRANDS.includes(v)) return v
  }
  return null
}

export function readBrand({ search, cookie } = {}) {
  return explicitBrand(search) ?? cookieBrand(cookie) ?? 'current'
}

export function applyBrand(brand, { explicit } = {}) {
  document.documentElement.dataset.brand = brand
  if (!explicit) return
  const secure = location.protocol === 'https:' ? '; Secure' : ''
  document.cookie = `${COOKIE}=${brand}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`
  const url = new URL(location.href)
  url.searchParams.delete('brand')
  history.replaceState(history.state, '', url.pathname + url.search + url.hash)
}

// The link that switches to `brand`: the current path, other params and hash kept,
// with `brand` set. A plain href, so following it reloads and applyBrand runs again.
export function brandHref(brand, { pathname, search, hash }) {
  const params = new URLSearchParams(search || '')
  params.set('brand', brand)
  return `${pathname}?${params}${hash || ''}`
}

export function pickPage(brand, Current, V4) {
  return brand === 'v4' && V4 ? V4 : Current
}
