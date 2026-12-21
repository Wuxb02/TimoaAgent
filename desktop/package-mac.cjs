// 使用锁定版本的本机 Electron，独立封装已编译的主进程和页面。
const {execFileSync: run}=require('node:child_process')
const {mkdirSync,cpSync,writeFileSync,renameSync,existsSync,rmSync,readFileSync}=require('node:fs')
const {version,main,productName}=require('./package.json')
const probe=process.argv.includes('--probe')
const name=probe?'TimoaProbe':productName
const bundle='out/'+name+'.app'
const root=bundle+'/Contents'
const app=root+'/Resources/app'
mkdirSync('out',{recursive:true})
if(existsSync(bundle)){
  const old=JSON.parse(readFileSync(app+'/package.json','utf8'))
  if(old.name!==name)throw Error('Unexpected package name')
  rmSync(bundle,{recursive:true})
}
run('ditto',['node_modules/electron/dist/Electron.app',bundle])
mkdirSync(app,{recursive:true})
writeFileSync(app+'/package.json',JSON.stringify({name,version,main:probe?'notification-probe.cjs':main}))
if(probe)cpSync('notification-probe.cjs',app+'/notification-probe.cjs')
else for(const path of ['dist','dist-electron/electron','node_modules/ws']){
  cpSync(path,app+'/'+path,{recursive:true})
}
renameSync(root+'/MacOS/Electron',root+'/MacOS/'+name)
for(const [key,value] of Object.entries({
  CFBundleName:name,CFBundleDisplayName:name,CFBundleExecutable:name,
  CFBundleIdentifier:'local.timoa.'+name.toLowerCase(),CFBundleShortVersionString:version,CFBundleVersion:version
}))run('plutil',['-replace',key,'-string',value,root+'/Info.plist'])
run('codesign',['--force','--deep','--sign','-',bundle])
run('codesign',['--verify','--deep','--strict',bundle])
console.log(bundle)
