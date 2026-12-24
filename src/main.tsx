import React from 'react'
import ReactDOM from 'react-dom/client'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { App } from './App'
import { isTauriRuntime } from './lib/runtime'
import './index.css'
import 'sonner/dist/styles.css'

const isExportWindow = isTauriRuntime() && getCurrentWindow().label === 'export'
const ExportPage = React.lazy(() =>
  import('./components/editor/export-page').then((module) => ({ default: module.ExportPage }))
)

ReactDOM.createRoot(document.getElementById('root')!).render(
  isExportWindow ? (
    <React.Suspense fallback={null}>
      <ExportPage />
    </React.Suspense>
  ) : (
    <React.StrictMode>
      <App />
    </React.StrictMode>
  ),
)
