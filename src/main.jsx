import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/tokens.css'
import './styles/fonts-v4.css'
import './index.css'
import App from './App.jsx'
import { readBrand, applyBrand, explicitBrand } from './lib/brand'
import { BrandProvider } from './lib/brandContext'

const brand = readBrand({ search: location.search, cookie: document.cookie })
applyBrand(brand, { explicit: explicitBrand(location.search) !== null })

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <BrandProvider brand={brand}>
      <App />
    </BrandProvider>
  </StrictMode>,
)
