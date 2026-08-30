#!/usr/bin/env node
/**
 * コンテナイメージをビルドして、専用の ECR リポジトリへ push する。
 *
 * 使い方:
 *   pnpm image:push probe -- --env dev --profile sso-myaws
 *
 * **push が成功したら、そのまま該当スタックの deploy まで実行する。**
 * digest を手で貼り直す必要はない。push だけしたいときは --no-deploy を付ける。
 *
 * 初回だけは ECR リポジトリを先に作る必要がある（空のリポジトリでは Lambda を
 * 作成できないため）。
 *
 *   pnpm cdk deploy VoiceRecognition-EcrStack-dev -c env=dev -c probeImageDigest=bootstrap
 *
 * **タグではなく digest を CDK へ渡す。** タグを固定名にすると、イメージを
 * 更新しても CloudFormation が「ImageUri が変わっていない」と判断して
 * Lambda を更新せず、古いイメージのまま動き続ける。
 *
 * 前提: docker と aws CLI が使えること。指定プロファイルの認証が有効であること。
 */
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * push できるイメージの一覧。
 *
 * ASR（§6.4）を追加するときはここに1行足す。イメージは probe とは別に持つ。
 * あちらは数GBになるうえ、更新のタイミングも違うため（CLAUDE.md）。
 */
const IMAGES = {
  probe: {
    description: '① メタデータ取得（ffprobe）',
    context: join('apps', 'api'),
    dockerfile: join('docker', 'probe', 'Dockerfile'),
    stack: 'EcrStack',
    uriOutput: 'ProbeRepositoryUri',
    cdkContextKey: 'probeImageDigest',
    /** push 後に deploy するスタック。このイメージを使う Lambda がいる方 */
    deployStack: 'PreprocessStack',
  },
}

/**
 * ビルドするマシンの CPU で結果が変わらないよう amd64 に固定する。
 * ASR の GPU イメージが amd64 でしか動かないため、そちらに合わせている（CLAUDE.md）。
 */
const PLATFORM = 'linux/amd64'

function fail(message) {
  console.error(`エラー: ${message}`)
  process.exit(1)
}

function parseArgs(argv) {
  const args = {
    image: undefined,
    env: 'dev',
    profile: undefined,
    region: undefined,
    deploy: true,
  }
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
    } else if (key === '--no-deploy') {
      args.deploy = false
    } else if (!key.startsWith('--')) {
      args.image = key
    }
  }
  return args
}

function aws(cliArgs, { profile, region }) {
  const full = [...cliArgs]
  if (profile) full.push('--profile', profile)
  if (region) full.push('--region', region)
  try {
    return execFileSync('aws', full, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    const stderr = (error.stderr ?? '').toString().trim()
    if (stderr.includes('Token has expired')) {
      fail(`認証が切れています。aws sso login --profile ${profile ?? '<プロファイル>'} を実行してください`)
    }
    fail(`aws CLI の実行に失敗しました\n${stderr}`)
  }
}

/** コマンドを画面に出しながら実行する。失敗したらそこで止める。 */
function run(command, commandArgs, options = {}) {
  console.log(`  $ ${command} ${commandArgs.join(' ')}`)
  try {
    execFileSync(command, commandArgs, { stdio: 'inherit', cwd: REPO_ROOT, ...options })
  } catch {
    fail(`${command} が失敗しました`)
  }
}

const args = parseArgs(process.argv.slice(2))

const image = IMAGES[args.image]
if (!image) {
  const names = Object.keys(IMAGES).join(' | ')
  fail(`イメージ名を指定してください（${names}）\n例: pnpm image:push probe -- --env dev --profile sso-myaws`)
}

const stackName = `VoiceRecognition-${image.stack}-${args.env}`
console.log(`${args.image}（${image.description}）を push します`)
console.log(`  スタック: ${stackName}`)

// リポジトリの物理名は指定していない（命名方針は CLAUDE.md 参照）ため、
// 名前はデプロイ済みスタックの出力から取る。
const raw = aws(
  ['cloudformation', 'describe-stacks', '--stack-name', stackName, '--query', 'Stacks[0].Outputs', '--output', 'json'],
  args,
)
const outputs = Object.fromEntries((JSON.parse(raw) ?? []).map((o) => [o.OutputKey, o.OutputValue]))
const repositoryUri = outputs[image.uriOutput]
if (!repositoryUri) {
  fail(
    `スタック ${stackName} に出力 ${image.uriOutput} がありません。\n` +
      `先に pnpm cdk deploy ${stackName} -c env=${args.env} を実行してください。`,
  )
}
const registry = repositoryUri.split('/')[0]
const repositoryName = repositoryUri.split('/').slice(1).join('/')

// タグは「いつ push したか」の目印にすぎない。同一性は digest が担保する。
// **latest は使わない。** digest を渡し忘れたまま deploy したときに、
// 黙って動いてしまうのを防ぐため（bin/cdk.ts のコメント参照）。
const now = new Date()
const pad = (n) => String(n).padStart(2, '0')
const tag = [
  now.getFullYear(),
  pad(now.getMonth() + 1),
  pad(now.getDate()),
  '-',
  pad(now.getHours()),
  pad(now.getMinutes()),
  pad(now.getSeconds()),
].join('')
const imageRef = `${repositoryUri}:${tag}`

console.log(`\n[1/4] ビルド（platform=${PLATFORM}）`)
run('docker', [
  'buildx',
  'build',
  '--platform',
  PLATFORM,
  // **provenance / sbom を無効にする。** 有効だとマニフェストリスト
  // （OCI イメージインデックス）が出力されるが、Lambda はそれを受け付けず、
  // 単一のイメージマニフェストを要求する。
  '--provenance=false',
  '--sbom=false',
  '-f',
  join(image.context, image.dockerfile),
  '-t',
  imageRef,
  '--load',
  image.context,
])

console.log('\n[2/4] ECR へログインして push')
const password = aws(['ecr', 'get-login-password'], args).trim()
run('docker', ['login', '--username', 'AWS', '--password-stdin', registry], { input: password, stdio: ['pipe', 'inherit', 'inherit'] })
run('docker', ['push', imageRef])

console.log('\n[3/4] digest を取得')
const digest = aws(
  [
    'ecr',
    'describe-images',
    '--repository-name',
    repositoryName,
    '--image-ids',
    `imageTag=${tag}`,
    '--query',
    'imageDetails[0].imageDigest',
    '--output',
    'text',
  ],
  args,
).trim()

if (!digest.startsWith('sha256:')) {
  fail(`digest を取得できませんでした（${digest}）`)
}

console.log(`  タグ   : ${tag}`)
console.log(`  digest : ${digest}`)

// **push した digest をそのまま deploy へ渡す。** 人が転記すると、
// 貼り忘れて `latest` のままデプロイし、イメージが見つからず失敗する
// （実際に起きた。CLAUDE.md「コンテナイメージの運用」を参照）。
//
// cdk に --region は無い。リージョンはプロファイルか AWS_REGION で決まる。
const deployTarget = `VoiceRecognition-${image.deployStack}-${args.env}`
const deployArgs = [
  'cdk',
  'deploy',
  deployTarget,
  '-c',
  `env=${args.env}`,
  '-c',
  `${image.cdkContextKey}=${digest}`,
  ...(args.profile ? ['--profile', args.profile] : []),
]

if (!args.deploy) {
  console.log('\n--no-deploy が指定されたため、ここで終了します。')
  console.log('デプロイするには:')
  console.log(`  pnpm ${deployArgs.join(' ')}`)
  process.exit(0)
}

console.log(`\n[4/4] デプロイ（${deployTarget}）`)
run('pnpm', deployArgs)

console.log('\n完了しました。')
console.log(`  ${deployTarget} が ${digest} のイメージを使うようになりました。`)
