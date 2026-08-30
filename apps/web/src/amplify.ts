import { Amplify } from 'aws-amplify'
import { cognitoUserPoolsTokenProvider } from 'aws-amplify/auth/cognito'
import { sessionStorage } from 'aws-amplify/utils'

const userPoolId = import.meta.env.VITE_COGNITO_USER_POOL_ID
const userPoolClientId = import.meta.env.VITE_COGNITO_USER_POOL_CLIENT_ID

if (!userPoolId || !userPoolClientId) {
  throw new Error(
    '.env.development に VITE_COGNITO_USER_POOL_ID と VITE_COGNITO_USER_POOL_CLIENT_ID を設定してください',
  )
}

Amplify.configure({
  Auth: {
    Cognito: {
      userPoolId,
      userPoolClientId,
    },
  },
})

// トークンの保管先を sessionStorage にする（設計書 §7.6）。
// 既定は localStorage で、タブを閉じてもトークンが残る。
// sessionStorage にするとタブを閉じた時点で破棄され、共用端末での取り違えを防げる。
cognitoUserPoolsTokenProvider.setKeyValueStorage(sessionStorage)
