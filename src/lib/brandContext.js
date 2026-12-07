// Brand context (portal v4 plan, Task 12). The brand is chosen once in main.jsx,
// before the first render, and is read-only for the session: there is no setter.
// Plain .js with createElement, so react-refresh/only-export-components does not
// count the hook exported beside the provider.
import { createContext, createElement, useContext } from 'react'

const BrandContext = createContext('current')

export function BrandProvider({ brand, children }) {
  return createElement(BrandContext.Provider, { value: brand }, children)
}

export function useBrand() {
  return useContext(BrandContext)
}
