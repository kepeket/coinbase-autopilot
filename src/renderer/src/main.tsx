import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import TrayPanel from './TrayPanel'
import './styles.css'

const isTray = window.location.hash === '#tray'
if (isTray) document.body.classList.add('tray-popup')

createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>{isTray ? <TrayPanel /> : <App />}</React.StrictMode>
)
