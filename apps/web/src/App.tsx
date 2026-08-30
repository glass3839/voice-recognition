/**
 * 画面のルーティング。
 *
 * **認証の要否でルートを2種類に分ける**（設計書 §6.2 / §7）。
 *   - 搬入ページ: 外部クライアントが使う。Cognito アカウントを持たないため認証しない
 *   - それ以外  : 社内ユーザー向け。Cognito のログインを必須にする
 */
import { Authenticator } from '@aws-amplify/ui-react'
import { Navigate, Route, Routes } from 'react-router'
import IngestPage from '@/features/ingest/IngestPage'
import IssueIngestTokenPage from '@/features/admin/ingestTokens/IssueIngestTokenPage'
import AssetListPage from '@/features/admin/assets/AssetListPage'

export default function App() {
  return (
    <Routes>
      {/* 認証なし。トークンが資格情報になる（設計書 §6.2） */}
      <Route path="/ingest/:token" element={<IngestPage />} />

      {/* 社内ユーザー向け。ここから先はログインが必要 */}
      <Route path="*" element={<InternalRoutes />} />
    </Routes>
  )
}

function InternalRoutes() {
  return (
    <Authenticator hideSignUp>
      <Routes>
        <Route path="/assets" element={<AssetListPage />} />
        <Route path="/assets/new" element={<IssueIngestTokenPage />} />
        <Route path="*" element={<Navigate to="/assets" replace />} />
      </Routes>
    </Authenticator>
  )
}
