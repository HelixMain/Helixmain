import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import App from './App'
import './theme.css'

// The same build serves the public directory at the host root (`/directory/`,
// `/cards/:id`, `/submit`, `/review`) and the legacy dashboard under `/dashboard/`.
// Vite emits assets under `/dashboard/assets/` (vite.config.ts base), so the SPA
// shell can be served from either mount without rebuilding. The basename is
// chosen from the incoming path so internal owner routes keep working.
const pathname = window.location.pathname
const publicRoot =
  pathname === '/' ||
  pathname === '/directory' ||
  pathname.startsWith('/directory/') ||
  pathname === '/submit' ||
  pathname.startsWith('/submit/') ||
  pathname === '/review' ||
  pathname.startsWith('/review/') ||
  pathname === '/cards' ||
  pathname.startsWith('/cards/')
const basename = publicRoot ? '' : '/dashboard'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter basename={basename}>
      <App />
    </BrowserRouter>
  </React.StrictMode>
)
