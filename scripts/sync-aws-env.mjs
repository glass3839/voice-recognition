#!/usr/bin/env node
/**
 * デプロイ済み CloudFormation スタックの出力値から、フロントエンド用の env ファイルを生成する。
 *
 * 生成先: apps/web/.env.<viteMode>.local
 *   - Vite の読み込み順は .env → .env.local → .env.<mode> → .env.<mode>.local（後ろほど優先）
 *   - *.local は apps/web/.gitignore で除外されるため、git に入らない
 *
 * 使い方:
 *   pnpm sync:env -- --env dev --profile sso-myaws
 *
 * 前提: aws CLI がインストール済みで、指定プロファイルの認証が有効であること。
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** CDK の環境名 → Vite のモード名 */
const VITE_MODE = { dev: 'development', prod: 'production' }

/**
 * 取り込む出力値の対応表。
 * [スタック名の接頭辞, 出力キー] → フロントで使う VITE_ 変数名
 */
const MAPPINGS = [
  { stack: 'AuthStack', output: 'UserPoolId', viteVar: 'VITE_COGNITO_USER_POOL_ID' },
  { stack: 'AuthStack', output: 'UserPoolClientId', viteVar: 'VITE_COGNITO_USER_POOL_CLIENT_ID' },
  { stack: 'ApiStack', output: 'ApiEndpoint', viteVar: 'VITE_API_ENDPOINT' },
]

// ここに載せてよいのは、ブラウザに露出しても問題ない値だけ。
// VITE_ 付きの変数はビルド成果物に埋め込まれ、誰でも読める。
// S3 バケット名や DynamoDB テーブル名は載せないこと。フロントは API 経由でしか
// これらに触れない設計であり（署名付き URL、設計書 §6.2）、知る必要がない。

function parseArgs(argv) {
  const args = { env: 'dev', profile: undefined, region: undefined }
  for (let i = 0; i < argv.length; i += 1) {
    const [key, inlineValue] = argv[i].split('=')
    const value = inlineValue ?? argv[i + 1]
    const consumeNext = inlineValue === undefined
    if (key === '--env') {
      args.env = value
      if (consumeNext) i += 1
    } else if (key === '--profile') {
      args.profile = value
      if (consumeNext) i += 1
    } else if (key === '--region') {
      args.region = value
      if (consumeNext) i += 1
    }
  }
  return args
}

function fail(message) {
  console.error(`エラー: ${message}`)
  process.exit(1)
}

/** CloudFormation スタックの Outputs を { キー: 値 } で返す */
function describeOutputs(stackName, { profile, region }) {
  const cliArgs = [
    'cloudformation',
    'describe-stacks',
    '--stack-name',
    stackName,
    '--query',
    'Stacks[0].Outputs',
    '--output',
    'json',
  ]
  if (profile) cliArgs.push('--profile', profile)
  if (region) cliArgs.push('--region', region)

  let raw
  try {
    raw = execFileSync('aws', cliArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    const stderr = (error.stderr ?? '').toString().trim()
    if (stderr.includes('does not exist')) {
      fail(`スタック ${stackName} が存在しません。先に cdk deploy を実行してください。`)
    }
    fail(`aws CLI の実行に失敗しました（${stackName}）\n${stderr}`)
  }

  const outputs = JSON.parse(raw) ?? []
  return Object.fromEntries(outputs.map((o) => [o.OutputKey, o.OutputValue]))
}

const args = parseArgs(process.argv.slice(2))

const viteMode = VITE_MODE[args.env]
if (!viteMode) {
  fail(`不正な --env です: ${args.env}（${Object.keys(VITE_MODE).join(' | ')} を指定してください）`)
}

// スタックごとに1回だけ describe-stacks を呼ぶ
const stackNames = [...new Set(MAPPINGS.map((m) => m.stack))]
const outputsByStack = {}
for (const stack of stackNames) {
  const stackName = `VoiceRecognition-${stack}-${args.env}`
  outputsByStack[stack] = describeOutputs(stackName, args)
  console.log(`  読み取り: ${stackName}`)
}

const lines = []
const missing = []
for (const { stack, output, viteVar } of MAPPINGS) {
  const value = outputsByStack[stack][output]
  if (value === undefined) {
    missing.push(`${stack}.${output}`)
    continue
  }
  lines.push(`${viteVar}=${value}`)
}

if (missing.length > 0) {
  fail(`スタックに次の出力がありません: ${missing.join(', ')}`)
}

const outputPath = join(REPO_ROOT, 'apps', 'web', `.env.${viteMode}.local`)
const header = [
  '# このファイルは scripts/sync-aws-env.mjs が生成したものです。手で編集しないでください。',
  `# 生成元: CloudFormation スタック（env=${args.env}）の出力値`,
  '# 再生成: pnpm sync:env -- --env ' + args.env + (args.profile ? ` --profile ${args.profile}` : ''),
  '#',
  '# git 管理外（apps/web/.gitignore の *.local）。',
  '# .env.' + viteMode + ' より優先されます。',
  '',
]
writeFileSync(outputPath, [...header, ...lines, ''].join('\n'), 'utf8')

console.log(`  生成: apps/web/.env.${viteMode}.local`)
for (const line of lines) {
  console.log(`    ${line}`)
}
