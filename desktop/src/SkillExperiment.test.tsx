import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Report } from './SkillExperiment'

function render(status: string) {
  const cache = new QueryClient()
  cache.setQueryData(['skill-rsi', 'job'], {
    status, name: 'lookup', completed_trials: 12, usage: {}, rounds: [], observations: {}, source_runs: [],
    seed: {instructions: 'Read the record.'}, winner: {instructions: 'Check output.'}, winner_hash: 'abc',
    ablations: [{index: 1, reason: 'dependent_edit'}],
  })
  return renderToStaticMarkup(<QueryClientProvider client={cache}>
    <Report id="job" labels={{source: '检查来源'}} refresh={() => undefined}/>
  </QueryClientProvider>)
}

describe('Skill experiment review', () => {
  it('only offers publication for passing jobs and starts with unchecked review', () => {
    const page = render('awaiting_review')
    expect(page).toContain('无法单独撤销')
    expect(page).toMatch(/<button[^>]*disabled[^>]*>复核并发布此版本/)
    expect(render('failed')).not.toContain('复核并发布')
    expect(render('rejected')).not.toContain('复核并发布')
  })
  it('offers cancellation while running and withdrawal for a first release', () => {
    expect(render('running')).toContain('停止实验')
    expect(render('promoted')).toContain('撤回并停用')
  })
})
