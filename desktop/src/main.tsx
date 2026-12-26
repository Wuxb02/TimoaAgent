import React from 'react'
import ReactDOM from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import './styles.css'

const client = new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: 1500 } } })
// 独立审批窗口无需载入会话、Markdown 渲染和设置代码。
const approval=window.location.hash==='#approval'
if (!approval) void window.koreNext?.setTheme(localStorage.getItem('timoa-theme') || 'system')
const Surface=React.lazy(()=>approval?import('./ApprovalWindow'):import('./App'))
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={client}>
      <React.Suspense fallback={<main role="status">正在加载…</main>}>
        <Surface/>
      </React.Suspense>
    </QueryClientProvider>
  </React.StrictMode>
)

