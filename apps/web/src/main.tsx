import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import '@aws-amplify/ui-react/styles.css'
import './amplify'
import './index.css'
import App from './App.tsx'

// 認証はここでは掛けない。搬入ページ（/ingest/:token）は外部クライアントが使うため
// ログイン不要で、社内向け画面だけがログインを必要とする（設計書 §6.2 / §7）。
// この振り分けは App.tsx のルーティングで行う。
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
