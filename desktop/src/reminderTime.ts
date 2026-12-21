// 从目标时区两侧的偏移反推所有合法时刻，不让 Date 自动修正跳时。
export function choices(local:string,timezone:string){
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(local))return []
  const wall=Date.parse(local+':00Z')
  if(!Number.isFinite(wall))return []
  const fmt=new Intl.DateTimeFormat('sv-SE',{timeZone:timezone,dateStyle:'short',timeStyle:'medium',hourCycle:'h23'})
  const format=(ms:number)=>fmt.format(ms).replace(' ','T')
  const offsets=new Set<number>()
  for(const hours of [-36,0,36]){
    const t=wall+hours*3600000
    offsets.add((Date.parse(format(t)+'Z')-t)/60000)
  }
  const pad=(n:number)=>String(n).padStart(2,'0')
  return [...offsets].filter(offset=>format(wall-offset*60000)===local+':00').map(offset=>{
    const n=Math.abs(offset)
    return local+':00'+(offset<0?'-':'+')+pad(Math.floor(n/60))+':'+pad(n%60)
  })
}
