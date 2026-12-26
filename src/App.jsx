import { useEffect } from 'react'
import { BrowserRouter, Routes, Route } from 'react-router-dom'
import Navbar from './components/Navbar'
import MapPage from './pages/MapPage'
import RegisterNode from './pages/RegisterNode'
import AddNodePage from './pages/AddNodePage'
import AboutPage from './pages/AboutPage'
import NodePage from './pages/NodePage'
import NodeReportPage from './pages/NodeReportPage'
import SpeciesPage from './pages/SpeciesPage'
import DonatePage from './pages/DonatePage'
import JournalPage from './pages/JournalPage'
import DonatePrompt from './components/DonatePrompt'
import BrandPage from './components/BrandPage'
import TodayV4 from './pages/v4/TodayV4'
import NavbarV4 from './components/v4/NavbarV4'
import PreviewChip from './components/v4/PreviewChip'
import { AuthProvider } from './lib/auth'
import { initListenQueue } from './lib/listenQueue'
import './App.css'

function App() {
  useEffect(() => {
    const cleanup = initListenQueue()
    return cleanup
  }, [])

  return (
    <BrowserRouter>
      <AuthProvider>
        <div className="app">
          <BrandPage current={Navbar} v4={NavbarV4} />
          <main className="main-content">
            <Routes>
              <Route path="/" element={<BrandPage current={MapPage} v4={TodayV4} />} />
              <Route path="/node/:id" element={<BrandPage current={NodePage} />} />
              <Route path="/node/:id/report/:date" element={<BrandPage current={NodeReportPage} />} />
              <Route path="/species/:name" element={<BrandPage current={SpeciesPage} />} />
              <Route path="/journal/:handle" element={<BrandPage current={JournalPage} />} />
              {/* /add-node is the experience (invitation + build guide); /register is the
                  wizard it hands off to. Kept as separate routes so existing links to
                  /register keep working. */}
              <Route path="/add-node" element={<BrandPage current={AddNodePage} />} />
              <Route path="/register" element={<BrandPage current={RegisterNode} />} />
              <Route path="/about" element={<BrandPage current={AboutPage} />} />
              <Route path="/donate" element={<BrandPage current={DonatePage} />} />
            </Routes>
          </main>
          <DonatePrompt />
          <PreviewChip />
        </div>
      </AuthProvider>
    </BrowserRouter>
  )
}

export default App