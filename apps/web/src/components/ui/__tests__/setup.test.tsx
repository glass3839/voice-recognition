/**
 * 環境の疎通確認。
 *
 * Vitest / Testing Library / Tailwind / shadcn/ui が
 * 組み合わさって動くことを確かめる。
 */
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Button } from '@/components/ui/button'

describe('フロントエンドの実行環境', () => {
  it('shadcn/ui のコンポーネントを描画できる', () => {
    render(<Button>アップロード</Button>)
    expect(screen.getByRole('button', { name: 'アップロード' })).toBeInTheDocument()
  })

  it('パスエイリアス @/ が解決される', () => {
    // このファイル自身が "@/components/ui/button" を import できている時点で成立する
    expect(Button).toBeDefined()
  })

  it('Tailwind のクラスがそのまま属性に出る', () => {
    render(<Button className="mt-4">送信</Button>)
    expect(screen.getByRole('button')).toHaveClass('mt-4')
  })
})
