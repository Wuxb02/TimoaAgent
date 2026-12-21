import { useMutation, useQueryClient } from '@tanstack/react-query'
import { rpc } from './rpc'
import type { MemoryItem } from './types'

export function MemoryRevision({item}:{item:MemoryItem}) {
  const client=useQueryClient()
  const revision=useMutation({
    mutationFn:(fields:FormData)=>rpc.call('memory.revise',{
      memory_id:item.id, source_ref:'用户在我的记忆中纠正',
      title:fields.get('title'),summary:fields.get('summary'),content:fields.get('content')
    }),
    onSuccess:()=>client.invalidateQueries({queryKey:['memory']})
  })
  if(revision.isSuccess)return <p role="status">纠正已提交，审核通过后生效。</p>
  return <details>
    <summary>纠正记忆</summary>
    <form className="revision" onSubmit={event=>{
      event.preventDefault()
      revision.mutate(new FormData(event.currentTarget))
    }}>
      <label>标题<input name="title" defaultValue={item.title} required maxLength={120}/></label>
      <label>摘要<input name="summary" defaultValue={item.summary} required/></label>
      <label>内容<textarea name="content" defaultValue={item.content} required/></label>
      <button disabled={revision.isPending}>提交审核</button>
      {revision.error&&<p role="alert">{revision.error.message}</p>}
    </form>
  </details>
}
